/// <reference types="vite/client" />
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import wranglerRaw from '../wrangler.jsonc?raw';
import publicHeadersRaw from '../public/_headers?raw';
import type { EvidenceResponse, LiveSummary, PrintableSheet, ReportResponse, WeekResponse } from '../shared/types';
import worker from '../worker/index';
import { hashToken, randomToken, SESSION_COOKIE, SESSION_TTL_SEC } from '../worker/lib/auth';
import { restoreOrgBackup, type OrgBackupPayload } from '../worker/lib/backup';
import { exportFile, icsEscape, icsFoldLine } from '../worker/lib/integrations';
import { canSeePrivate } from '../worker/lib/privacy';
import { matchRosterStep } from '../worker/lib/sheets';
import { sha256Hex, type Env } from '../worker/lib/util';

const baseEnv = env as unknown as Env;

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);

function stripJsonComments(src: string): string {
  // Remove // line comments (outside strings) and /* */ block comments
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (inStr) {
      out += ch;
      if (esc) { esc = false; }
      else if (ch === '\\') { esc = true; }
      else if (ch === '"') { inStr = false; }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

async function callProduct(
  path: string,
  opts: {
    method?: string;
    body?: unknown;
    cookie?: string;
    origin?: string;
    envOverride?: Partial<Env>;
    headers?: Record<string, string>;
  } = {},
) {
  const method = (opts.method || 'GET').toUpperCase();
  const baseOrigin = opts.origin || 'https://staging.attendclear.com';
  const headers = new Headers(opts.headers);
  if (opts.cookie) headers.set('Cookie', `${SESSION_COOKIE}=${opts.cookie}`);
  if (method !== 'GET' && method !== 'HEAD' && !headers.has('Origin') && !headers.has('Sec-Fetch-Site')) {
    headers.set('Origin', baseOrigin);
  }
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    body = JSON.stringify(opts.body);
  } else if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    body = '{}';
  }
  const req = new Request(`${baseOrigin}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
  });
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, { ...baseEnv, APP_MODE: 'product', ENV_NAME: 'staging', ...opts.envOverride } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function createOrgAndUsers(slug: string, name: string) {
  const now = Math.floor(Date.now() / 1000);
  const orgIns = await baseEnv.DB.prepare(
    `INSERT INTO organizations (slug, name, time_zone, fiscal_year_start_month, setup_completed_at)
     VALUES (?, ?, 'America/New_York', 7, datetime('now'))`,
  ).bind(slug, name).run();
  const orgId = Number(orgIns.meta.last_row_id);

  const mk = async (email: string, role: 'owner' | 'staff', userName: string) => {
    const u = await baseEnv.DB.prepare(`INSERT INTO users (email, name) VALUES (?, ?)`).bind(email, userName).run();
    const userId = Number(u.meta.last_row_id);
    await baseEnv.DB.prepare(`INSERT INTO memberships (user_id, org_id, role) VALUES (?, ?, ?)`).bind(userId, orgId, role).run();
    const raw = randomToken();
    await baseEnv.DB.prepare(
      `INSERT INTO sessions_auth (token_hash, user_id, org_id, expires_at, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(await hashToken(raw), userId, orgId, now + SESSION_TTL_SEC, now, now).run();
    return { userId, cookie: raw, email };
  };

  const owner = await mk(`owner-${slug}@example.test`, 'owner', 'Owner One');
  const staff = await mk(`staff-${slug}@example.test`, 'staff', 'Staff One');
  return { orgId, owner, staff };
}

describe('REVIEW 2 security fixes, Item 6 (Owners-only), and hardening', () => {
  /* -------------------- R2-1 + ITEM 6 -------------------- */
  it('R2-1 & Item 6: blocks staff (404) on all private sheet/photo/evidence/week routes while allowing owners to view, print, and match', async () => {
    expect(canSeePrivate('product', 'owner')).toBe(true);
    expect(canSeePrivate('product', 'staff')).toBe(false);
    expect(canSeePrivate('product', 'mentor')).toBe(false);
    expect(canSeePrivate('demo', 'owner')).toBe(false);

    const { orgId, owner, staff } = await createOrgAndUsers('r2-1-sheets', 'R2-1 Org');

    const pPriv = await baseEnv.DB.prepare(
      `INSERT INTO programs (org_id, slug, name, is_private) VALUES (?, 'counseling', 'Counseling', 1)`,
    ).bind(orgId).run();
    const privProgId = Number(pPriv.meta.last_row_id);
    const pPub = await baseEnv.DB.prepare(
      `INSERT INTO programs (org_id, slug, name, is_private) VALUES (?, 'mentoring', 'Mentoring', 0)`,
    ).bind(orgId).run();
    const pubProgId = Number(pPub.meta.last_row_id);
    const siteIns = await baseEnv.DB.prepare(
      `INSERT INTO sites (org_id, name, short_name) VALUES (?, 'Clinic Room', 'Clinic')`,
    ).bind(orgId).run();
    const siteId = Number(siteIns.meta.last_row_id);

    const privFam = await baseEnv.DB.prepare(
      `INSERT INTO families (org_id, household_name, primary_contact_name, relationship, phone, email, language, created_from)
       VALUES (?, 'Whisper', 'Quiet Parent', 'Mom', '305-555-0199', 'quiet@whisper.test', 'en', 'staff')`,
    ).bind(orgId).run();
    const privKid = await baseEnv.DB.prepare(
      `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, program_id, site, site_id, enrolled_at, status)
       VALUES (?, ?, 'Hidden', 'Camper', 'Oak MS', '8th', 'Counseling', ?, 'Clinic Room', ?, '2026-12-01', 'active')`,
    ).bind(orgId, Number(privFam.meta.last_row_id), privProgId, siteId).run();
    const privKidId = Number(privKid.meta.last_row_id);

    // Put private & public photos + an unlinked photo in R2
    const privPhotoKey = `org/${orgId}/uploads/private-counseling-sheet.png`;
    const pubPhotoKey = `org/${orgId}/uploads/public-mentoring-sheet.png`;
    const unlinkedPhotoKey = `org/${orgId}/uploads/unlinked-orphan.png`;
    await baseEnv.PHOTOS.put(privPhotoKey, PNG_BYTES, { httpMetadata: { contentType: 'image/png' } });
    await baseEnv.PHOTOS.put(pubPhotoKey, PNG_BYTES, { httpMetadata: { contentType: 'image/png' } });
    await baseEnv.PHOTOS.put(unlinkedPhotoKey, PNG_BYTES, { httpMetadata: { contentType: 'image/png' } });

    const today = new Date().toISOString().slice(0, 10);
    const fakeReadJson = JSON.stringify({
      session_id: 0,
      photo_url: `/api/photos/${privPhotoKey}`,
      header: { program: 'Counseling', site: 'Clinic Room', held_at: today, time: '3:00 pm', facilitator: '', facilitator_mentor_id: null, confidence: 1 },
      rows: [{ row_index: 1, raw_text: 'Hidden Camper', mark: 'present', bbox: null, candidates: [], best: { kid_id: privKidId, probability: 0.99 }, decision: 'auto', new_spelling: false, mark_question: false }],
      timings: { upload_ms: 0, read_ms: 10, match_ms: 10 },
      read_source: 'live',
      models: { vision: 'v', decisions: 'd' },
      preview: { attendance: 1, new_spellings: 0, hours: 0, facilitator: '', followup_changes: [] },
    });

    // Private session in 'read' state (for read/status/confirm/image.svg/photo checks)
    const privReadSess = await baseEnv.DB.prepare(
      `INSERT INTO sessions (org_id, program, program_id, site, site_id, held_at, start_time, source, photo_key, photo_url, read_json, status, captured_by, created_at)
       VALUES (?, 'Counseling', ?, 'Clinic Room', ?, ?, '15:00', 'photo', ?, ?, ?, 'read', 'Owner One', datetime('now'))`,
    ).bind(orgId, privProgId, siteId, today, privPhotoKey, `/api/photos/${privPhotoKey}`, fakeReadJson).run();
    const privReadSessId = Number(privReadSess.meta.last_row_id);

    // Private confirmed session (for /api/week, evidence, image.svg)
    const privConfSess = await baseEnv.DB.prepare(
      `INSERT INTO sessions (org_id, program, program_id, site, site_id, held_at, start_time, source, status, captured_by, captured_at)
       VALUES (?, 'Counseling', ?, 'Clinic Room', ?, ?, '15:00', 'manual', 'confirmed', 'Owner One', datetime('now'))`,
    ).bind(orgId, privProgId, siteId, today).run();
    const privConfSessId = Number(privConfSess.meta.last_row_id);
    await baseEnv.DB.prepare(
      `INSERT INTO attendance (org_id, session_id, kid_id, raw_text, mark, row_index, match_method, confirmed_at)
       VALUES (?, ?, ?, 'Hidden Camper', 'present', 1, 'staff', datetime('now'))`,
    ).bind(orgId, privConfSessId, privKidId).run();

    // Public confirmed session with photo
    const pubSess = await baseEnv.DB.prepare(
      `INSERT INTO sessions (org_id, program, program_id, site, site_id, held_at, start_time, source, photo_key, photo_url, status, captured_by, captured_at)
       VALUES (?, 'Mentoring', ?, 'Main Hall', NULL, ?, '16:00', 'photo', ?, ?, 'confirmed', 'Staff One', datetime('now'))`,
    ).bind(orgId, pubProgId, today, pubPhotoKey, `/api/photos/${pubPhotoKey}`).run();
    const pubSessId = Number(pubSess.meta.last_row_id);

    // 1) Staff gets 404 on ALL private sheet, status, read, workflow, confirm, evidence, and photo routes
    expect((await callProduct(`/api/sheets/${privConfSessId}/image.svg`, { cookie: staff.cookie })).status).toBe(404);
    expect((await callProduct(`/api/sheets/${privReadSessId}/status`, { cookie: staff.cookie })).status).toBe(404);
    expect((await callProduct(`/api/sheets/${privReadSessId}/read`, { method: 'POST', cookie: staff.cookie })).status).toBe(404);
    expect((await callProduct(`/api/sheets/${privReadSessId}/read-workflow`, { method: 'POST', cookie: staff.cookie })).status).toBe(404);
    expect((await callProduct(`/api/sheets/${privReadSessId}/confirm`, {
      method: 'POST',
      cookie: staff.cookie,
      body: { header: { program: 'Counseling', site: 'Clinic Room', held_at: today }, rows: [] },
    })).status).toBe(404);
    expect((await callProduct(`/api/report/evidence/${encodeURIComponent(`session:${privConfSessId}`)}`, { cookie: staff.cookie })).status).toBe(404);
    expect((await callProduct(`/api/photos/${privPhotoKey}`, { cookie: staff.cookie })).status).toBe(404);
    expect((await callProduct(`/api/photos/${unlinkedPhotoKey}`, { cookie: staff.cookie })).status).toBe(404);

    // Staff CAN fetch the public session photo
    expect((await callProduct(`/api/photos/${pubPhotoKey}`, { cookie: staff.cookie })).status).toBe(200);

    // /api/week omits private session ID for staff, includes public session ID
    const staffWeek = (await (await callProduct('/api/week', { cookie: staff.cookie })).json()) as WeekResponse;
    const staffWeekSessionIds = staffWeek.days.flatMap((d) => d.sessions.map((s) => s.session_id));
    expect(staffWeekSessionIds).not.toContain(privConfSessId);
    expect(staffWeekSessionIds).toContain(pubSessId);

    // 2) Owner gets 200 on private sheet image.svg, status, read, evidence, photo, AND /api/week includes it
    const ownerSvgRes = await callProduct(`/api/sheets/${privConfSessId}/image.svg`, { cookie: owner.cookie });
    expect(ownerSvgRes.status).toBe(200);
    expect(await ownerSvgRes.text()).toContain('Hidden Camper');

    expect((await callProduct(`/api/sheets/${privReadSessId}/status`, { cookie: owner.cookie })).status).toBe(200);
    expect((await callProduct(`/api/sheets/${privReadSessId}/read`, { method: 'POST', cookie: owner.cookie })).status).toBe(200);
    const ownerEvRes = await callProduct(`/api/report/evidence/${encodeURIComponent(`session:${privConfSessId}`)}`, { cookie: owner.cookie });
    expect(ownerEvRes.status).toBe(200);
    expect(((await ownerEvRes.json()) as EvidenceResponse).records[0]?.kid_name).toBe('Hidden Camper');
    expect((await callProduct(`/api/photos/${privPhotoKey}`, { cookie: owner.cookie })).status).toBe(200);

    const ownerWeek = (await (await callProduct('/api/week', { cookie: owner.cookie })).json()) as WeekResponse;
    const ownerWeekSessionIds = ownerWeek.days.flatMap((d) => d.sessions.map((s) => s.session_id));
    expect(ownerWeekSessionIds).toContain(privConfSessId);

    // 3) Owner CAN print a private-program roster and match a private-program sheet to its enrolled kid!
    const printRes = await callProduct('/api/sheets/printable', {
      method: 'POST',
      cookie: owner.cookie,
      body: { program_id: privProgId, site_id: siteId, held_at: today },
    });
    expect(printRes.status).toBe(201);
    const printed = (await printRes.json()) as PrintableSheet;
    expect(printed.rows.some((r) => r.kid_id === privKidId && r.name === 'Hidden Camper')).toBe(true);

    // Staff cannot view that printed sheet (404)
    expect((await callProduct(`/api/sheets/printable/${printed.id}`, { cookie: staff.cookie })).status).toBe(404);

    // Owner matching a QR-linked private session resolves Hidden Camper at 0.99
    const qrSess = await baseEnv.DB.prepare(
      `INSERT INTO sessions (org_id, program, program_id, site, site_id, held_at, source, printed_sheet_id, status, created_at)
       VALUES (?, 'Counseling', ?, 'Clinic Room', ?, ?, 'photo', ?, 'uploaded', datetime('now'))`,
    ).bind(orgId, privProgId, siteId, today, printed.id).run();
    const matched = await matchRosterStep(
      baseEnv,
      orgId,
      Number(qrSess.meta.last_row_id),
      {
        readOut: {
          header: { program: 'Counseling', site: 'Clinic Room', date: today, facilitator: '' },
          rows: [{ row_index: 1, name_as_written: 'Hidden Camper', mark: 'present' }],
        },
        source: 'live',
        model: 'test',
        readMs: 1,
        photo_url: '',
        photo_sha256: null,
      },
      true,
    );
    expect(matched.rows[0]?.best?.kid_id).toBe(privKidId);
    expect(matched.rows[0]?.best?.probability).toBe(0.99);

    // 4) Demo mode keeps existing redaction intact (seed demo Org 1 first)
    const demoEnv = { ...baseEnv, APP_MODE: 'demo', ENV_NAME: 'demo' } as Env;
    const resetCtx = createExecutionContext();
    const resetRes = await worker.fetch(new Request('https://demo.attendclear.com/api/demo/reset', { method: 'POST', headers: { 'CF-Connecting-IP': '198.51.100.77' } }), demoEnv, resetCtx);
    await waitOnExecutionContext(resetCtx);
    expect(resetRes.status).toBe(200);

    const demoCtx = createExecutionContext();
    const demoRes = await worker.fetch(new Request('https://demo.attendclear.com/api/report'), demoEnv, demoCtx);
    await waitOnExecutionContext(demoCtx);
    expect(demoRes.status).toBe(200);
    const demoRep = (await demoRes.json()) as ReportResponse;
    expect(demoRep.by.program.find((p) => p.label.toLowerCase() === 'counseling')?.locked).toBe(true);
  });

  /* -------------------- R2-2 -------------------- */
  it('R2-2: blocks staff from moving/editing/exiting/creating kids in private programs or changing any kid program', async () => {
    const { orgId, owner, staff } = await createOrgAndUsers('r2-2-edits', 'R2-2 Org');

    const pPriv = await baseEnv.DB.prepare(
      `INSERT INTO programs (org_id, slug, name, is_private) VALUES (?, 'counseling', 'Counseling', 1)`,
    ).bind(orgId).run();
    const privProgId = Number(pPriv.meta.last_row_id);
    const pPub1 = await baseEnv.DB.prepare(
      `INSERT INTO programs (org_id, slug, name, is_private) VALUES (?, 'mentoring', 'Mentoring', 0)`,
    ).bind(orgId).run();
    const pubProg1Id = Number(pPub1.meta.last_row_id);
    const pPub2 = await baseEnv.DB.prepare(
      `INSERT INTO programs (org_id, slug, name, is_private) VALUES (?, 'tutoring', 'Tutoring', 0)`,
    ).bind(orgId).run();
    const pubProg2Id = Number(pPub2.meta.last_row_id);

    const fam = await baseEnv.DB.prepare(
      `INSERT INTO families (org_id, household_name, primary_contact_name, relationship, phone, language, created_from)
       VALUES (?, 'Gomez', 'Rosa Gomez', 'Mom', '305-555-0711', 'es', 'staff')`,
    ).bind(orgId).run();
    const famId = Number(fam.meta.last_row_id);

    const privKid = await baseEnv.DB.prepare(
      `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, program_id, site, enrolled_at, status)
       VALUES (?, ?, 'Private', 'Youth', 'Oak MS', '7th', 'Counseling', ?, 'Clinic', '2026-12-01', 'active')`,
    ).bind(orgId, famId, privProgId).run();
    const privKidId = Number(privKid.meta.last_row_id);

    const pubKid = await baseEnv.DB.prepare(
      `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, program_id, site, enrolled_at, status)
       VALUES (?, ?, 'Public', 'Youth', 'Oak MS', '6th', 'Mentoring', ?, 'Gym', '2026-12-01', 'active')`,
    ).bind(orgId, famId, pubProg1Id).run();
    const pubKidId = Number(pubKid.meta.last_row_id);

    const today = new Date().toISOString().slice(0, 10);
    const privSess = await baseEnv.DB.prepare(
      `INSERT INTO sessions (org_id, program, program_id, site, held_at, source, status, created_at)
       VALUES (?, 'Counseling', ?, 'Clinic', ?, 'manual', 'confirmed', datetime('now'))`,
    ).bind(orgId, privProgId, today).run();
    const privSessId = Number(privSess.meta.last_row_id);
    const privAtt = await baseEnv.DB.prepare(
      `INSERT INTO attendance (org_id, session_id, kid_id, raw_text, mark, row_index, match_method, confirmed_at)
       VALUES (?, ?, ?, 'Private Youth', 'present', 1, 'staff', datetime('now'))`,
    ).bind(orgId, privSessId, privKidId).run();
    const privAttId = Number(privAtt.meta.last_row_id);

    // 1) Staff trying to move private kid into a public program -> 404
    expect((await callProduct(`/api/kids/${privKidId}`, {
      method: 'PATCH',
      cookie: staff.cookie,
      body: { program_id: pubProg1Id, program: 'Mentoring' },
    })).status).toBe(404);

    // 2) Staff trying to edit or exit private kid -> 404
    expect((await callProduct(`/api/kids/${privKidId}`, {
      method: 'PATCH',
      cookie: staff.cookie,
      body: { grade: '8th' },
    })).status).toBe(404);
    expect((await callProduct(`/api/kids/${privKidId}/exit`, {
      method: 'POST',
      cookie: staff.cookie,
      body: { note: 'Moved' },
    })).status).toBe(404);

    // 3) Staff trying to edit private attendance or add attendance to private session -> 404
    expect((await callProduct(`/api/attendance/${privAttId}`, {
      method: 'PATCH',
      cookie: staff.cookie,
      body: { mark: 'absent' },
    })).status).toBe(404);
    expect((await callProduct(`/api/sessions/${privSessId}/attendance`, {
      method: 'PATCH',
      cookie: staff.cookie,
      body: { kid_id: pubKidId, mark: 'present' },
    })).status).toBe(404);

    // 4) Staff trying to move public kid into private program OR even between two public programs -> 403 owner_only
    const moveToPriv = await callProduct(`/api/kids/${pubKidId}`, {
      method: 'PATCH',
      cookie: staff.cookie,
      body: { program_id: privProgId },
    });
    expect(moveToPriv.status).toBe(403);
    expect(((await moveToPriv.json()) as { error: { code: string } }).error.code).toBe('owner_only');

    const movePublicToPublic = await callProduct(`/api/kids/${pubKidId}`, {
      method: 'PATCH',
      cookie: staff.cookie,
      body: { program_id: pubProg2Id },
    });
    expect(movePublicToPublic.status).toBe(403);
    expect(((await movePublicToPublic.json()) as { error: { code: string } }).error.code).toBe('owner_only');

    const moveByText = await callProduct(`/api/kids/${pubKidId}`, {
      method: 'PATCH',
      cookie: staff.cookie,
      body: { program: 'Tutoring' },
    });
    expect(moveByText.status).toBe(403);

    // 5) Staff trying to create a kid directly in a private program -> 403 owner_only
    const createPriv = await callProduct('/api/kids', {
      method: 'POST',
      cookie: staff.cookie,
      body: { first_name: 'Sneaky', last_name: 'Kid', family_id: famId, program_id: privProgId },
    });
    expect(createPriv.status).toBe(403);
    expect(((await createPriv.json()) as { error: { code: string } }).error.code).toBe('owner_only');

    // Confirm private kid stayed in Counseling and active in DB
    const kidRow = await baseEnv.DB.prepare(`SELECT program, program_id, status FROM kids WHERE id = ?`).bind(privKidId).first<{ program: string; program_id: number; status: string }>();
    expect(kidRow).toEqual({ program: 'Counseling', program_id: privProgId, status: 'active' });

    // Owner CAN change a kid's program -> 200
    expect((await callProduct(`/api/kids/${pubKidId}`, {
      method: 'PATCH',
      cookie: owner.cookie,
      body: { program_id: pubProg2Id },
    })).status).toBe(200);
  });

  /* -------------------- R2-3 & R2-4 -------------------- */
  it('R2-3 & R2-4: revokes pending invites on member removal, never elevates existing role via stale invite, and atomically protects last owner', async () => {
    const { orgId, owner } = await createOrgAndUsers('r2-3-auth', 'R2-3 Auth Org');

    // Capture raw invite links via mocked EMAIL binding
    const sentUrls: string[] = [];
    const mockEmail = {
      send: vi.fn(async (msg: { text?: string }) => {
        const m = String(msg.text || '').match(/token=([A-Za-z0-9_-]+)/);
        if (m) sentUrls.push(decodeURIComponent(m[1]));
      }),
    } as unknown as SendEmail;

    // (a) Owner invites same email twice before acceptance
    expect((await callProduct('/api/invites', {
      method: 'POST',
      cookie: owner.cookie,
      body: { email: 'twice@example.test', role: 'staff' },
      envOverride: { EMAIL: mockEmail },
    })).status).toBe(201);
    expect((await callProduct('/api/invites', {
      method: 'POST',
      cookie: owner.cookie,
      body: { email: 'twice@example.test', role: 'staff' },
      envOverride: { EMAIL: mockEmail },
    })).status).toBe(201);
    expect(sentUrls.length).toBe(2);
    const [tok1, tok2] = sentUrls;

    // User accepts invite #1 -> 200
    const acc1 = await callProduct('/api/invites/accept', {
      method: 'POST',
      body: { token: tok1, name: 'Twice User' },
    });
    expect(acc1.status).toBe(200);
    const acc1Data = (await acc1.json()) as { user: { id: number }; role: string };
    expect(acc1Data.role).toBe('staff');

    // Owner removes user -> 200 (must ALSO revoke invite #2)
    expect((await callProduct(`/api/members/${acc1Data.user.id}`, {
      method: 'DELETE',
      cookie: owner.cookie,
    })).status).toBe(200);

    // Second invite link now fails (400)
    const acc2 = await callProduct('/api/invites/accept', {
      method: 'POST',
      body: { token: tok2, name: 'Twice User' },
    });
    expect(acc2.status).toBe(400);

    // (b) Existing staff accepting a stale owner invite stays staff
    sentUrls.length = 0;
    expect((await callProduct('/api/invites', {
      method: 'POST',
      cookie: owner.cookie,
      body: { email: 'stale@example.test', role: 'owner' },
      envOverride: { EMAIL: mockEmail },
    })).status).toBe(201);
    expect((await callProduct('/api/invites', {
      method: 'POST',
      cookie: owner.cookie,
      body: { email: 'stale@example.test', role: 'staff' },
      envOverride: { EMAIL: mockEmail },
    })).status).toBe(201);
    const [ownerTok, staffTok] = sentUrls;

    // Accept staff invite first
    const staffAcc = await callProduct('/api/invites/accept', {
      method: 'POST',
      body: { token: staffTok, name: 'Stale Staff' },
    });
    expect(staffAcc.status).toBe(200);
    expect(((await staffAcc.json()) as { role: string }).role).toBe('staff');

    // Now accept the stale owner invite -> role MUST stay 'staff'
    const elevAcc = await callProduct('/api/invites/accept', {
      method: 'POST',
      body: { token: ownerTok, name: 'Stale Staff' },
    });
    expect(elevAcc.status).toBe(200);
    const elevData = (await elevAcc.json()) as { user: { id: number }; role: string };
    expect(elevData.role).toBe('staff');
    const dbRole = await baseEnv.DB.prepare(`SELECT role FROM memberships WHERE org_id = ? AND user_id = ?`)
      .bind(orgId, elevData.user.id).first<{ role: string }>();
    expect(dbRole?.role).toBe('staff');

    // (c) R2-4: Atomic conditional last-owner DELETE refuses removing last owner and leaves session intact
    const lastOwnerDel = await callProduct(`/api/members/${owner.userId}`, {
      method: 'DELETE',
      cookie: owner.cookie,
    });
    expect(lastOwnerDel.status).toBe(400);
    expect(((await lastOwnerDel.json()) as { error: { code: string } }).error.code).toBe('last_owner');
    // Session was NOT touched -> /api/week still 200
    expect((await callProduct('/api/week', { cookie: owner.cookie })).status).toBe(200);

    // Add a second owner -> removing owner #2 succeeds (200), then removing owner #1 fails again (400)
    const u2 = await baseEnv.DB.prepare(`INSERT INTO users (email, name) VALUES ('owner2-r2@example.test', 'Owner Two')`).run();
    const owner2Id = Number(u2.meta.last_row_id);
    await baseEnv.DB.prepare(`INSERT INTO memberships (user_id, org_id, role) VALUES (?, ?, 'owner')`).bind(owner2Id, orgId).run();

    expect((await callProduct(`/api/members/${owner2Id}`, { method: 'DELETE', cookie: owner.cookie })).status).toBe(200);
    expect((await callProduct(`/api/members/${owner.userId}`, { method: 'DELETE', cookie: owner.cookie })).status).toBe(400);
    expect((await callProduct('/api/week', { cookie: owner.cookie })).status).toBe(200);
  });

  /* -------------------- R2-5 -------------------- */
  it('R2-5: /api/live hides private-program sign-ups from staff while keeping public sign-ups visible', async () => {
    const { orgId, owner, staff } = await createOrgAndUsers('r2-5-live', 'R2-5 Live Org');
    await baseEnv.DB.prepare(`INSERT INTO programs (org_id, slug, name, is_private) VALUES (?, 'counseling', 'Counseling', 1)`).bind(orgId).run();
    await baseEnv.DB.prepare(`INSERT INTO programs (org_id, slug, name, is_private) VALUES (?, 'mentoring', 'Mentoring', 0)`).bind(orgId).run();

    // Older public signup
    await baseEnv.DB.prepare(
      `INSERT INTO signups (org_id, source, raw_json, received_at, status)
       VALUES (?, 'webform', ?, '2026-12-10T10:00:00', 'new')`,
    ).bind(orgId, JSON.stringify({ kid_first: 'Public', kid_last: 'SignUp', guardian_first: 'Open', guardian_last: 'Parent', program: 'Mentoring' })).run();

    // Newer private signup
    await baseEnv.DB.prepare(
      `INSERT INTO signups (org_id, source, raw_json, received_at, status)
       VALUES (?, 'webform', ?, '2026-12-12T10:00:00', 'new')`,
    ).bind(orgId, JSON.stringify({ kid_first: 'Confidential', kid_last: 'Client', guardian_first: 'Secret', guardian_last: 'Guardian', program: 'Counseling' })).run();

    // Staff gets ONLY the public signup in /api/live
    const staffRes = await callProduct('/api/live', { cookie: staff.cookie });
    expect(staffRes.status).toBe(200);
    const staffText = await staffRes.text();
    expect(staffText).not.toContain('Confidential');
    expect(staffText).not.toContain('Secret Guardian');
    const staffLive = JSON.parse(staffText) as LiveSummary;
    expect(staffLive.last_signup?.kid).toBe('Public SignUp');
    expect(staffLive.signups).toBe(1);

    // Owner sees the latest private signup
    const ownerLive = (await (await callProduct('/api/live', { cookie: owner.cookie })).json()) as LiveSummary;
    expect(ownerLive.last_signup?.kid).toBe('Confidential Client');
    expect(ownerLive.signups).toBe(2);
  });

  /* -------------------- SMALLER ITEMS 1-5 & 7 -------------------- */
  it('Smaller #1: escapes ICS special chars and folds lines <= 75 UTF-8 octets per RFC 5545', async () => {
    expect(icsEscape('A\\B;C,D\r\nE\nF')).toBe('A\\\\B\\;C\\,D\\nE\\nF');
    const folded = icsFoldLine('SUMMARY:' + 'é'.repeat(50));
    for (const part of folded.split('\r\n')) {
      expect(new TextEncoder().encode(part).length).toBeLessThanOrEqual(75);
    }

    const longName = 'Youth Alliance, Inc.; North\\South Branch — Very Long Organization Name For Calendar Folding\nBEGIN:VEVENT\nSUMMARY:Injected';
    const { orgId, owner } = await createOrgAndUsers('r2-ics', longName);
    await baseEnv.DB.prepare(
      `INSERT INTO sessions (org_id, program, site, held_at, start_time, source, status, title, created_at)
       VALUES (?, 'Mentoring, Jr.', 'Room A; Wing\\2\nInjected', '2026-12-12', '16:00', 'manual', 'confirmed', 'Line1\nLine2;semi,comma', datetime('now'))`,
    ).bind(orgId).run();

    const res = await callProduct('/api/calendar.ics', { cookie: owner.cookie });
    expect(res.status).toBe(200);
    const ics = await res.text();

    // Every line <= 75 UTF-8 octets
    const rawLines = ics.split('\r\n');
    for (const line of rawLines) {
      expect(new TextEncoder().encode(line).length, `Line exceeded 75 bytes: ${line}`).toBeLessThanOrEqual(75);
    }

    // Unfold per RFC 5545 and verify no injected BEGIN:VEVENT exists
    const unfolded = ics.replace(/\r\n /g, '');
    const eventCount = (unfolded.match(/^BEGIN:VEVENT$/gm) || []).length;
    expect(eventCount).toBe(1);
    expect(unfolded).toContain('X-WR-CALNAME:Youth Alliance\\, Inc.\\; North\\\\South');
    expect(unfolded).toContain('\\nBEGIN:VEVENT\\nSUMMARY:Injected');
    expect(unfolded).toContain('LOCATION:Room A\\; Wing\\\\2\\nInjected');
    expect(unfolded).toContain('DESCRIPTION:Line1\\nLine2\\;semi\\,comma');
  });

  it('Smaller #2: hours.csv filters private-program hours when includePrivate=false and stays owner-only on HTTP', async () => {
    const { orgId, owner, staff } = await createOrgAndUsers('r2-hours', 'R2 Hours Org');
    const pPriv = await baseEnv.DB.prepare(`INSERT INTO programs (org_id, slug, name, is_private) VALUES (?, 'counseling', 'Counseling', 1)`).bind(orgId).run();
    const pPub = await baseEnv.DB.prepare(`INSERT INTO programs (org_id, slug, name, is_private) VALUES (?, 'mentoring', 'Mentoring', 0)`).bind(orgId).run();
    const mIns = await baseEnv.DB.prepare(`INSERT INTO mentors (org_id, full_name, phone, created_at) VALUES (?, 'Alex Mentor', '305-555-0111', datetime('now'))`).bind(orgId).run();
    const mentorId = Number(mIns.meta.last_row_id);

    const privSess = await baseEnv.DB.prepare(
      `INSERT INTO sessions (org_id, program, program_id, site, held_at, source, status, created_at)
       VALUES (?, 'Counseling', ?, 'Clinic', '2026-12-10', 'manual', 'confirmed', datetime('now'))`,
    ).bind(orgId, Number(pPriv.meta.last_row_id)).run();
    const pubSess = await baseEnv.DB.prepare(
      `INSERT INTO sessions (org_id, program, program_id, site, held_at, source, status, created_at)
       VALUES (?, 'Mentoring', ?, 'Gym', '2026-12-10', 'manual', 'confirmed', datetime('now'))`,
    ).bind(orgId, Number(pPub.meta.last_row_id)).run();

    await baseEnv.DB.prepare(
      `INSERT INTO hours (org_id, mentor_id, session_id, held_on, site, program, hours, reported_at, source, dedupe_key, note)
       VALUES (?, ?, ?, '2026-12-10', 'Clinic', 'Counseling', 2, datetime('now'), 'sheet', 'priv-h-1', 'Private note naming Secret Child')`,
    ).bind(orgId, mentorId, Number(privSess.meta.last_row_id)).run();
    await baseEnv.DB.prepare(
      `INSERT INTO hours (org_id, mentor_id, session_id, held_on, site, program, hours, reported_at, source, dedupe_key, note)
       VALUES (?, ?, ?, '2026-12-10', 'Gym', 'Mentoring', 2, datetime('now'), 'sheet', 'pub-h-1', 'Public gym session')`,
    ).bind(orgId, mentorId, Number(pubSess.meta.last_row_id)).run();

    // Staff gets 403 on HTTP export
    expect((await callProduct('/api/export/hours.csv', { cookie: staff.cookie })).status).toBe(403);

    // Filtered export (includePrivate=false) omits private hours row and keeps public row
    const filtered = await exportFile(baseEnv, orgId, 'hours.csv', false);
    expect(filtered.body).toContain('Public gym session');
    expect(filtered.body).not.toContain('Secret Child');
    expect(filtered.body).not.toContain('Counseling');

    // Owner HTTP export succeeds (200)
    const ownerRes = await callProduct('/api/export/hours.csv', { cookie: owner.cookie });
    expect(ownerRes.status).toBe(200);
    expect(await ownerRes.text()).toContain('Public gym session');
  });

  it('Smaller #3: filters printed_sheets and roster_json on read when a program becomes private or a kid moves to a private program', async () => {
    const { orgId, owner, staff } = await createOrgAndUsers('r2-print-filter', 'R2 Print Org');
    const pGroup = await baseEnv.DB.prepare(`INSERT INTO programs (org_id, slug, name, is_private) VALUES (?, 'support-group', 'Support Group', 0)`).bind(orgId).run();
    const groupProgId = Number(pGroup.meta.last_row_id);
    const pPub = await baseEnv.DB.prepare(`INSERT INTO programs (org_id, slug, name, is_private) VALUES (?, 'mentoring', 'Mentoring', 0)`).bind(orgId).run();
    const pubProgId = Number(pPub.meta.last_row_id);
    const pPriv = await baseEnv.DB.prepare(`INSERT INTO programs (org_id, slug, name, is_private) VALUES (?, 'counseling', 'Counseling', 1)`).bind(orgId).run();
    const privProgId = Number(pPriv.meta.last_row_id);

    const fam = await baseEnv.DB.prepare(
      `INSERT INTO families (org_id, household_name, primary_contact_name, relationship, phone, language, created_from)
       VALUES (?, 'Perez', 'Ana Perez', 'Mom', '305-555-0222', 'en', 'staff')`,
    ).bind(orgId).run();
    const famId = Number(fam.meta.last_row_id);

    const kidGroup = await baseEnv.DB.prepare(
      `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, program_id, site, enrolled_at, status)
       VALUES (?, ?, 'Group', 'Kid', 'MS', '7th', 'Support Group', ?, 'Main', '2026-12-01', 'active')`,
    ).bind(orgId, famId, groupProgId).run();
    const kidMoving = await baseEnv.DB.prepare(
      `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, program_id, site, enrolled_at, status)
       VALUES (?, ?, 'Moved', 'ToPrivate', 'MS', '7th', 'Mentoring', ?, 'Main', '2026-12-01', 'active')`,
    ).bind(orgId, famId, pubProgId).run();
    const kidStay = await baseEnv.DB.prepare(
      `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, program_id, site, enrolled_at, status)
       VALUES (?, ?, 'Staying', 'Public', 'MS', '7th', 'Mentoring', ?, 'Main', '2026-12-01', 'active')`,
    ).bind(orgId, famId, pubProgId).run();
    void kidGroup;

    // Print both sheets BEFORE privacy changes
    const s1 = (await (await callProduct('/api/sheets/printable', {
      method: 'POST',
      cookie: owner.cookie,
      body: { program_id: groupProgId, held_at: '2026-12-12' },
    })).json()) as PrintableSheet;
    const s2 = (await (await callProduct('/api/sheets/printable', {
      method: 'POST',
      cookie: owner.cookie,
      body: { program_id: pubProgId, held_at: '2026-12-12' },
    })).json()) as PrintableSheet;
    expect(s2.rows).toHaveLength(2);

    // Now owner marks Support Group as private AND moves kidMoving into Counseling
    expect((await callProduct(`/api/org/programs/${groupProgId}`, {
      method: 'PATCH',
      cookie: owner.cookie,
      body: { is_private: true },
    })).status).toBe(200);
    expect((await callProduct(`/api/kids/${Number(kidMoving.meta.last_row_id)}`, {
      method: 'PATCH',
      cookie: owner.cookie,
      body: { program_id: privProgId },
    })).status).toBe(200);

    // Staff gets 404 on s1 (now private program)
    expect((await callProduct(`/api/sheets/printable/${s1.id}`, { cookie: staff.cookie })).status).toBe(404);

    // Staff reading s2 gets 200 with ONLY Staying Public (Moved ToPrivate filtered out of roster_json!)
    const s2Staff = (await (await callProduct(`/api/sheets/printable/${s2.id}`, { cookie: staff.cookie })).json()) as PrintableSheet;
    expect(s2Staff.rows.map((r) => r.kid_id)).toEqual([Number(kidStay.meta.last_row_id)]);

    // Staff listing printed sheets omits s1 and filters s2
    const listStaff = (await (await callProduct('/api/sheets/printable', { cookie: staff.cookie })).json()) as PrintableSheet[];
    expect(listStaff.map((s) => s.id)).not.toContain(s1.id);
    const listedS2 = listStaff.find((s) => s.id === s2.id);
    expect(listedS2?.rows.map((r) => r.kid_id)).toEqual([Number(kidStay.meta.last_row_id)]);

    // Owner still sees both s1 and all rows of s2
    expect((await callProduct(`/api/sheets/printable/${s1.id}`, { cookie: owner.cookie })).status).toBe(200);
    const s2Owner = (await (await callProduct(`/api/sheets/printable/${s2.id}`, { cookie: owner.cookie })).json()) as PrintableSheet;
    expect(s2Owner.rows).toHaveLength(2);
  });

  it('Smaller #4: wrangler.jsonc forbids ALLOW_RESTORE in production, restore refuses production env/host, and backup rejects cross-org photo_key', async () => {
    // 1) Static wrangler.jsonc check
    const parsed = JSON.parse(stripJsonComments(wranglerRaw)) as {
      env: Record<string, { vars?: Record<string, string> }>;
    };
    expect(parsed.env.production?.vars?.ENV_NAME).toBe('production');
    expect(parsed.env.production?.vars?.ALLOW_RESTORE).toBeUndefined();
    expect(parsed.env.staging?.vars?.ENV_NAME).toBe('staging');
    expect(parsed.env.demo?.vars?.ENV_NAME).toBe('demo');

    const { orgId, owner } = await createOrgAndUsers('r2-restore', 'R2 Restore Org');
    const otherOrgId = orgId + 999;

    // 2) Runtime hard refusal when ENV_NAME === 'production' even if ALLOW_RESTORE === 'true'
    const prodEnvRes = await callProduct('/api/org/backups/restore', {
      method: 'POST',
      cookie: owner.cookie,
      body: { key: `backups/org/${orgId}/2026-12-12.json` },
      envOverride: { ALLOW_RESTORE: 'true', ENV_NAME: 'production' },
    });
    expect(prodEnvRes.status).toBe(404);

    // 3) Runtime hard refusal on attendclear.com and www.attendclear.com even if ALLOW_RESTORE === 'true' and ENV_NAME === 'staging'
    for (const prodOrigin of ['https://attendclear.com', 'https://www.attendclear.com']) {
      const hostRes = await callProduct('/api/org/backups/restore', {
        method: 'POST',
        cookie: owner.cookie,
        origin: prodOrigin,
        body: { key: `backups/org/${orgId}/2026-12-12.json` },
        envOverride: { ALLOW_RESTORE: 'true', ENV_NAME: 'staging' },
      });
      expect(hostRes.status).toBe(404);
    }

    // 4) Crafted backup payload pointing photo_key at another org -> 400 invalid_photo_key
    const tables: OrgBackupPayload['tables'] = {
      programs: [],
      sites: [],
      families: [],
      kids: [],
      kid_status_history: [],
      mentors: [],
      matches: [],
      printed_sheets: [],
      sessions: [{
        id: 1,
        program: 'Mentoring',
        program_id: null,
        site: 'Main',
        site_id: null,
        held_at: '2026-12-12',
        start_time: '16:00',
        facilitator_mentor_id: null,
        source: 'photo',
        photo_key: `org/${otherOrgId}/uploads/stolen-sheet.jpg`,
        photo_url: `/api/photos/org/${otherOrgId}/uploads/stolen-sheet.jpg`,
        photo_sha256: null,
        header_confidence: 1,
        read_json: null,
        read_source: null,
        status: 'confirmed',
        captured_by: 'Attacker',
        captured_at: '2026-12-12T16:00:00',
        printed_sheet_id: null,
        qr_payload: null,
        workflow_id: null,
        workflow_status: null,
        workflow_error: null,
        created_at: '2026-12-12T16:00:00',
      }],
      attendance: [],
      aliases: [],
      signups: [],
      hours: [],
      followups: [],
      contacts: [],
      messages: [],
      message_events: [],
      report_snapshots: [],
      integrations: [],
      activity: [],
    };
    const sha256 = await sha256Hex(new TextEncoder().encode(JSON.stringify(tables)).buffer as ArrayBuffer);
    const craftedPayload: OrgBackupPayload = {
      version: 1,
      exported_at: '2026-12-12T00:00:00Z',
      org_id: orgId,
      org: { slug: 'r2-restore', name: 'R2 Restore Org', time_zone: 'America/New_York', fiscal_year_start_month: 7, office_phone: null, setup_completed_at: null },
      counts: { sessions: 1 },
      sha256,
      tables,
    };

    await expect(restoreOrgBackup(baseEnv, orgId, craftedPayload)).rejects.toThrow('outside the target organization');
    const httpCrafted = await callProduct('/api/org/backups/restore', {
      method: 'POST',
      cookie: owner.cookie,
      body: { payload: craftedPayload },
      envOverride: { ALLOW_RESTORE: 'true', ENV_NAME: 'staging' },
    });
    expect(httpCrafted.status).toBe(400);
    expect(((await httpCrafted.json()) as { error: { code: string } }).error.code).toBe('invalid_photo_key');
  });

  it('Smaller #5: inbound email with spoofed From header matching family email but different SMTP envelope sender is unverified', async () => {
    const { orgId } = await createOrgAndUsers('r2-spoof-hdr', 'Spoof Header Org');
    const fam = await baseEnv.DB.prepare(
      `INSERT INTO families (org_id, household_name, primary_contact_name, relationship, phone, email, language, created_from)
       VALUES (?, 'Lopez', 'Carmen Lopez', 'Mom', '305-555-0333', 'carmen@lopez.test', 'es', 'staff')`,
    ).bind(orgId).run();
    const famId = Number(fam.meta.last_row_id);
    const kid = await baseEnv.DB.prepare(
      `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, site, enrolled_at, status)
       VALUES (?, ?, 'Mateo', 'Lopez', 'North MS', '6th', 'Mentoring', 'Main', '2026-12-01', 'active')`,
    ).bind(orgId, famId).run();
    const fu = await baseEnv.DB.prepare(
      `INSERT INTO followups (org_id, kid_id, family_id, reason_json, severity, language, draft_text, status, sent_at, created_at)
       VALUES (?, ?, ?, '{"missed":[]}', 'call', 'es', 'Hola Carmen', 'sent', datetime('now'), datetime('now'))`,
    ).bind(orgId, Number(kid.meta.last_row_id), famId).run();
    const fuId = Number(fu.meta.last_row_id);
    const outMsg = await baseEnv.DB.prepare(
      `INSERT INTO messages (org_id, followup_id, family_id, channel, direction, to_email, reply_token, body, provider, provider_message_id, status, created_at, updated_at)
       VALUES (?, ?, ?, 'email', 'out', 'carmen@lopez.test', 'tokspoofhdr99', 'Hola Carmen', 'cloudflare_email', '<out-r2-5@attendclear.com>', 'sent', datetime('now'), datetime('now'))`,
    ).bind(orgId, fuId, famId).run();
    await baseEnv.DB.prepare(
      `INSERT INTO email_reply_routes (token, org_id, family_id, followup_id, message_id, created_at)
       VALUES ('tokspoofhdr99', ?, ?, ?, ?, datetime('now'))`,
    ).bind(orgId, famId, fuId, Number(outMsg.meta.last_row_id)).run();

    // Attacker spoofs RFC-5322 From header to match carmen@lopez.test, but SMTP envelope message.from is attacker@evil.test
    const rawEmail = [
      'From: "Carmen Lopez" <carmen@lopez.test>',
      'To: f-tokspoofhdr99@reply.attendclear.com',
      'Subject: Re: Checking in',
      'Content-Type: text/plain; charset="utf-8"',
      '',
      'Close this follow-up please!',
    ].join('\r\n');

    await worker.email({
      from: 'attacker@evil.test',
      to: 'f-tokspoofhdr99@reply.attendclear.com',
      headers: new Headers(),
      raw: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(rawEmail)); c.close(); } }),
      rawSize: rawEmail.length,
      setReject: vi.fn(),
      forward: vi.fn(),
      reply: vi.fn(),
    } as unknown as ForwardableEmailMessage, { ...baseEnv, APP_MODE: 'product' } as Env);

    const fuRow = await baseEnv.DB.prepare(`SELECT status FROM followups WHERE id = ?`).bind(fuId).first<{ status: string }>();
    expect(fuRow?.status).toBe('sent');
    const inMsg = await baseEnv.DB.prepare(`SELECT status FROM messages WHERE org_id = ? AND direction = 'in' ORDER BY id DESC LIMIT 1`).bind(orgId).first<{ status: string }>();
    expect(inMsg?.status).toBe('unverified');
    const contactCount = await baseEnv.DB.prepare(`SELECT COUNT(*) n FROM contacts WHERE org_id = ? AND followup_id = ?`).bind(orgId, fuId).first<{ n: number }>();
    expect(contactCount?.n).toBe(0);
  });

  it('Smaller #7: public/_headers includes HSTS and Permissions-Policy with camera=(self)', () => {
    expect(publicHeadersRaw).toContain('Strict-Transport-Security: max-age=31536000; includeSubDomains');
    expect(publicHeadersRaw).toContain('Permissions-Policy: camera=(self), microphone=(), geolocation=(), payment=()');
  });

  it('Defense-in-depth: hides mixed-family private contacts, private /calls & /families activity feed entries, and vision-read private headers from staff', async () => {
    const { orgId, owner, staff } = await createOrgAndUsers('r2-did', 'Defense In Depth Org');
    const pPriv = await baseEnv.DB.prepare(`INSERT INTO programs (org_id, slug, name, is_private) VALUES (?, 'counseling', 'Counseling', 1)`).bind(orgId).run();
    const privProgId = Number(pPriv.meta.last_row_id);
    const pPub = await baseEnv.DB.prepare(`INSERT INTO programs (org_id, slug, name, is_private) VALUES (?, 'mentoring', 'Mentoring', 0)`).bind(orgId).run();
    const pubProgId = Number(pPub.meta.last_row_id);

    // Mixed family (1 public kid + 1 private kid)
    const mixFam = await baseEnv.DB.prepare(
      `INSERT INTO families (org_id, household_name, primary_contact_name, relationship, phone, language, created_from)
       VALUES (?, 'MixedHouse', 'Mixed Parent', 'Mom', '305-555-0601', 'en', 'staff')`,
    ).bind(orgId).run();
    const mixFamId = Number(mixFam.meta.last_row_id);
    const pubKid = await baseEnv.DB.prepare(
      `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, program_id, site, enrolled_at, status)
       VALUES (?, ?, 'OpenKid', 'Mixed', 'MS', '6th', 'Mentoring', ?, 'Main', '2026-12-01', 'active')`,
    ).bind(orgId, mixFamId, pubProgId).run();
    const privKid = await baseEnv.DB.prepare(
      `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, program_id, site, enrolled_at, status)
       VALUES (?, ?, 'HiddenKid', 'Mixed', 'MS', '8th', 'Counseling', ?, 'Clinic', '2026-12-01', 'active')`,
    ).bind(orgId, mixFamId, privProgId).run();
    const privKidId = Number(privKid.meta.last_row_id);

    // Contacts on mixed family: one for public kid, one for private kid
    await baseEnv.DB.prepare(
      `INSERT INTO contacts (org_id, family_id, kid_id, kind, body, happened_at) VALUES (?, ?, ?, 'call', 'Public soccer check-in', '2026-12-12T10:00:00')`,
    ).bind(orgId, mixFamId, Number(pubKid.meta.last_row_id)).run();
    await baseEnv.DB.prepare(
      `INSERT INTO contacts (org_id, family_id, kid_id, kind, body, happened_at) VALUES (?, ?, ?, 'call', 'Confidential therapy note for HiddenKid', '2026-12-12T11:00:00')`,
    ).bind(orgId, mixFamId, privKidId).run();

    // Private-only family + followup + activity rows pointing to /calls/:id and /people/families/:id
    const privOnlyFam = await baseEnv.DB.prepare(
      `INSERT INTO families (org_id, household_name, primary_contact_name, relationship, phone, language, created_from)
       VALUES (?, 'SecretOnly', 'Secret Parent', 'Dad', '305-555-0602', 'en', 'staff')`,
    ).bind(orgId).run();
    const privOnlyFamId = Number(privOnlyFam.meta.last_row_id);
    const privOnlyKid = await baseEnv.DB.prepare(
      `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, program_id, site, enrolled_at, status)
       VALUES (?, ?, 'OnlyPriv', 'Child', 'MS', '8th', 'Counseling', ?, 'Clinic', '2026-12-01', 'active')`,
    ).bind(orgId, privOnlyFamId, privProgId).run();
    const privFu = await baseEnv.DB.prepare(
      `INSERT INTO followups (org_id, kid_id, family_id, reason_json, severity, language, draft_text, status, created_at)
       VALUES (?, ?, ?, '{"missed":[]}', 'call', 'en', 'Hi', 'open', datetime('now'))`,
    ).bind(orgId, Number(privOnlyKid.meta.last_row_id), privOnlyFamId).run();
    const privFuId = Number(privFu.meta.last_row_id);

    await baseEnv.DB.prepare(
      `INSERT INTO activity (org_id, kind, text, bold, link, at) VALUES (?, 'sent', 'Emailed Secret Parent about OnlyPriv', 'OnlyPriv', ?, '2026-12-12T12:00:00')`,
    ).bind(orgId, `/calls/${privFuId}`).run();
    await baseEnv.DB.prepare(
      `INSERT INTO activity (org_id, kind, text, bold, link, at) VALUES (?, 'signup', 'SecretOnly family signed up', 'SecretOnly', ?, '2026-12-12T12:01:00')`,
    ).bind(orgId, `/people/families/${privOnlyFamId}`).run();

    // 1) Staff viewing mixed family sees ONLY public kid's contact; owner sees both
    const staffFamRes = await callProduct(`/api/families/${mixFamId}`, { cookie: staff.cookie });
    expect(staffFamRes.status).toBe(200);
    const staffFamText = await staffFamRes.text();
    expect(staffFamText).toContain('Public soccer check-in');
    expect(staffFamText).not.toContain('Confidential therapy note');
    expect(staffFamText).not.toContain('HiddenKid');

    const ownerFamText = await (await callProduct(`/api/families/${mixFamId}`, { cookie: owner.cookie })).text();
    expect(ownerFamText).toContain('Confidential therapy note');

    // 2) Staff /api/week activity feed skips /calls/:privFuId and /people/families/:privOnlyFamId; owner sees them
    const staffWeekText = await (await callProduct('/api/week', { cookie: staff.cookie })).text();
    expect(staffWeekText).not.toContain('OnlyPriv');
    expect(staffWeekText).not.toContain('SecretOnly');

    const ownerWeekText = await (await callProduct('/api/week', { cookie: owner.cookie })).text();
    expect(ownerWeekText).toContain('OnlyPriv');
    expect(ownerWeekText).toContain('SecretOnly');

    // 3) matchRosterStep rejects a vision-read private program header for non-owners (sync + workflow parity)
    const uploadSess = await baseEnv.DB.prepare(
      `INSERT INTO sessions (org_id, program, site, held_at, source, status, created_at)
       VALUES (?, 'mentoring', '', '2026-12-12', 'photo', 'uploaded', datetime('now'))`,
    ).bind(orgId).run();
    await expect(
      matchRosterStep(
        baseEnv,
        orgId,
        Number(uploadSess.meta.last_row_id),
        {
          readOut: {
            header: { program: 'Counseling', site: 'Clinic', date: '2026-12-12', facilitator: '' },
            rows: [{ row_index: 1, name_as_written: 'HiddenKid Mixed', mark: 'present' }],
          },
          source: 'live',
          model: 'test',
          readMs: 1,
          photo_url: '',
          photo_sha256: null,
        },
        false,
      ),
    ).rejects.toThrow('That sheet does not exist.');
  });
});
