/// <reference types="vite/client" />
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import type { EvidenceResponse, OrgBackupResponse, ReportResponse } from '../shared/types';
import worker from '../worker/index';
import { hashToken, randomToken, SESSION_COOKIE, SESSION_TTL_SEC } from '../worker/lib/auth';
import { csvCell } from '../worker/lib/integrations';
import { detectImageMime } from '../worker/lib/sheets';
import type { Env } from '../worker/lib/util';

const baseEnv = env as unknown as Env;

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0xff, 0xd9]);
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const HEIC_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0x00, 0x00, 0x00, 0x00]);

async function rawFetch(
  path: string,
  opts: {
    method?: string;
    headers?: Record<string, string>;
    body?: BodyInit;
    mode?: 'product' | 'demo';
    envOverride?: Partial<Env>;
  } = {},
) {
  const req = new Request(`https://staging.attendclear.com${path}`, {
    method: opts.method || 'GET',
    headers: opts.headers,
    ...(opts.body !== undefined ? { body: opts.body } : {}),
  });
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, { ...baseEnv, APP_MODE: opts.mode ?? 'product', ...opts.envOverride } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function callProduct(
  path: string,
  opts: {
    method?: string;
    body?: unknown;
    cookie?: string;
    isForm?: boolean;
    envOverride?: Partial<Env>;
    headers?: Record<string, string>;
  } = {},
) {
  const method = (opts.method || 'GET').toUpperCase();
  const headers = new Headers(opts.headers);
  if (opts.cookie) headers.set('Cookie', `${SESSION_COOKIE}=${opts.cookie}`);
  if (method !== 'GET' && method !== 'HEAD' && !headers.has('Origin') && !headers.has('Sec-Fetch-Site')) {
    headers.set('Origin', 'https://staging.attendclear.com');
  }
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    if (opts.isForm) {
      body = opts.body as BodyInit;
    } else {
      if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
      body = JSON.stringify(opts.body);
    }
  } else if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    body = '{}';
  }
  const req = new Request(`https://staging.attendclear.com${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
  });
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, { ...baseEnv, APP_MODE: 'product', ...opts.envOverride } as Env, ctx);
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

describe('REVIEW 1 security fixes and hardening', () => {
  /* -------------------- FIX 1 -------------------- */
  it('FIX 1: blocks cross-subdomain/cross-origin CSRF, enforces Content-Type, validates image magic bytes, and hardens /api/photos/*', async () => {
    const { orgId, owner } = await createOrgAndUsers('fix1-csrf', 'CSRF Test Org');
    const cookieHeader = `${SESSION_COOKIE}=${owner.cookie}`;

    // Cross-subdomain POST from demo.attendclear.com -> 403 csrf_blocked
    const badHeaderCases: Record<string, string>[] = [
      { Origin: 'https://demo.attendclear.com', 'Content-Type': 'application/json', Cookie: cookieHeader },
      { Origin: 'https://evil.example', 'Content-Type': 'application/json', Cookie: cookieHeader },
      { Origin: 'null', 'Content-Type': 'application/json', Cookie: cookieHeader },
      { 'Sec-Fetch-Site': 'same-site', 'Content-Type': 'application/json', Cookie: cookieHeader },
      { 'Content-Type': 'application/json', Cookie: cookieHeader }, // missing both Origin and Sec-Fetch-Site
    ];
    for (const badHeaders of badHeaderCases) {
      const r = await rawFetch('/api/invites', {
        method: 'POST',
        headers: badHeaders,
        body: JSON.stringify({ email: 'attacker@evil.example', role: 'owner' }),
      });
      expect(r.status).toBe(403);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('csrf_blocked');
    }

    // Wrong Content-Type (text/plain) even with valid same-origin -> 415
    const badCt = await rawFetch('/api/invites', {
      method: 'POST',
      headers: {
        Origin: 'https://staging.attendclear.com',
        'Content-Type': 'text/plain',
        Cookie: cookieHeader,
      },
      body: JSON.stringify({ email: 'attacker@evil.example', role: 'owner' }),
    });
    expect(badCt.status).toBe(415);
    expect(((await badCt.json()) as { error: { code: string } }).error.code).toBe('unsupported_media_type');

    // Sec-Fetch-Site: same-origin without Origin header succeeds on JSON route
    const sameOriginRes = await rawFetch('/api/invites', {
      method: 'POST',
      headers: {
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
      },
      body: JSON.stringify({ email: 'newstaff@example.test', role: 'staff' }),
    });
    expect(sameOriginRes.status).toBe(201);

    // Magic-byte sniffing unit checks
    expect(detectImageMime(JPEG_BYTES.buffer as ArrayBuffer)).toBe('image/jpeg');
    expect(detectImageMime(PNG_BYTES.buffer as ArrayBuffer)).toBe('image/png');
    expect(detectImageMime(HEIC_BYTES.buffer as ArrayBuffer)).toBe('image/heic');
    expect(detectImageMime(new TextEncoder().encode('<html><script>alert(1)</script></html>').buffer as ArrayBuffer)).toBeNull();

    // HTML upload disguised as image/jpeg rejected 400 in BOTH product and demo modes
    for (const mode of ['product', 'demo'] as const) {
      const htmlForm = new FormData();
      htmlForm.append('photo', new File(['<html><script>fetch("/api/invites")</script></html>'], 'exploit.jpg', { type: 'image/jpeg' }));
      const headers: Record<string, string> = mode === 'product'
        ? { Origin: 'https://staging.attendclear.com', Cookie: cookieHeader }
        : {};
      const htmlRes = await rawFetch('/api/sheets/upload', { method: 'POST', mode, headers, body: htmlForm });
      expect(htmlRes.status).toBe(400);
      expect(((await htmlRes.json()) as { error: { code: string } }).error.code).toBe('invalid_photo');
    }

    // Valid PNG disguised with client type text/html is stored with detected image/png, never client type
    const pngForm = new FormData();
    pngForm.append('photo', new File([PNG_BYTES], 'sheet.html', { type: 'text/html' }));
    const pngUp = await callProduct('/api/sheets/upload', { method: 'POST', cookie: owner.cookie, body: pngForm, isForm: true });
    expect(pngUp.status).toBe(200);
    const { photo_url } = (await pngUp.json()) as { photo_url: string };
    expect(photo_url.endsWith('.png')).toBe(true);

    const photoRes = await callProduct(photo_url, { cookie: owner.cookie });
    expect(photoRes.status).toBe(200);
    expect(photoRes.headers.get('content-type')).toBe('image/png');
    expect(photoRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(photoRes.headers.get('content-disposition')).toBe('inline');

    // Non-image object sitting in R2 is refused with 415 by GET /api/photos/*
    const evilKey = `org/${orgId}/uploads/legacy.html`;
    await baseEnv.PHOTOS.put(evilKey, '<html>pwned</html>', { httpMetadata: { contentType: 'text/html' } });
    const evilPhotoRes = await callProduct(`/api/photos/${evilKey}`, { cookie: owner.cookie });
    expect(evilPhotoRes.status).toBe(415);
  });

  /* -------------------- FIX 2 -------------------- */
  it('FIX 2: removes team member, revokes sessions/tokens immediately (401), blocks staff and last owner', async () => {
    const orgA = await createOrgAndUsers('fix2-a', 'Team Org A');
    const orgB = await createOrgAndUsers('fix2-b', 'Team Org B');

    // Confirm staff works before removal
    const before = await callProduct('/api/week', { cookie: orgA.staff.cookie });
    expect(before.status).toBe(200);

    // Staff cannot remove anyone -> 403
    const staffAttempt = await callProduct(`/api/members/${orgA.owner.userId}`, { method: 'DELETE', cookie: orgA.staff.cookie });
    expect(staffAttempt.status).toBe(403);

    // Owner cannot remove last owner -> 400 last_owner
    const lastOwnerRes = await callProduct(`/api/members/${orgA.owner.userId}`, { method: 'DELETE', cookie: orgA.owner.cookie });
    expect(lastOwnerRes.status).toBe(400);
    expect(((await lastOwnerRes.json()) as { error: { code: string } }).error.code).toBe('last_owner');

    // Cross-org removal -> 404
    const crossOrgRes = await callProduct(`/api/members/${orgB.staff.userId}`, { method: 'DELETE', cookie: orgA.owner.cookie });
    expect(crossOrgRes.status).toBe(404);

    // Owner removes staff -> 200
    const removedRes = await callProduct(`/api/members/${orgA.staff.userId}`, { method: 'DELETE', cookie: orgA.owner.cookie });
    expect(removedRes.status).toBe(200);

    // Removed staff's very next request gets 401 and /api/auth/me returns authenticated: false
    const nextReq = await callProduct('/api/week', { cookie: orgA.staff.cookie });
    expect(nextReq.status).toBe(401);
    const meAfter = await callProduct('/api/auth/me', { cookie: orgA.staff.cookie });
    expect(((await meAfter.json()) as { authenticated: boolean }).authenticated).toBe(false);
  });

  /* -------------------- FIX 4 -------------------- */
  it('FIX 4: hides private program ("Counseling" with is_private=1) kids and families from staff while allowing owners', async () => {
    const { orgId, owner, staff } = await createOrgAndUsers('fix4-priv', 'Privacy Org');

    // Create private program named "Counseling" and public program "Mentoring"
    const pPriv = await baseEnv.DB.prepare(
      `INSERT INTO programs (org_id, slug, name, is_private) VALUES (?, 'counseling-prog', 'Counseling', 1)`,
    ).bind(orgId).run();
    const privProgId = Number(pPriv.meta.last_row_id);
    const pPub = await baseEnv.DB.prepare(
      `INSERT INTO programs (org_id, slug, name, is_private) VALUES (?, 'mentoring', 'Mentoring', 0)`,
    ).bind(orgId).run();
    const pubProgId = Number(pPub.meta.last_row_id);

    // Private-only family + kid
    const privFam = await baseEnv.DB.prepare(
      `INSERT INTO families (org_id, household_name, primary_contact_name, relationship, phone, email, language, created_from)
       VALUES (?, 'Shadow', 'Hidden Parent', 'Mom', '305-555-0999', 'hidden@shadow.test', 'en', 'staff')`,
    ).bind(orgId).run();
    const privFamId = Number(privFam.meta.last_row_id);
    await baseEnv.DB.prepare(
      `INSERT INTO aliases (org_id, entity, entity_id, raw_text, normalized, source, probability, first_seen_at)
       VALUES (?, 'family', ?, 'Hidden Parent', 'hidden parent', 'record', 1, datetime('now'))`,
    ).bind(orgId, privFamId).run();

    const privKid = await baseEnv.DB.prepare(
      `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, program_id, site, enrolled_at, status)
       VALUES (?, ?, 'Secret', 'Child', 'Private School', '8th', 'Counseling', ?, 'Clinic Room', '2026-12-01', 'active')`,
    ).bind(orgId, privFamId, privProgId).run();
    const privKidId = Number(privKid.meta.last_row_id);
    await baseEnv.DB.prepare(
      `INSERT INTO aliases (org_id, entity, entity_id, raw_text, normalized, source, probability, first_seen_at)
       VALUES (?, 'kid', ?, 'Secret Child', 'secret child', 'record', 1, datetime('now'))`,
    ).bind(orgId, privKidId).run();

    // Public family + kid
    const pubFam = await baseEnv.DB.prepare(
      `INSERT INTO families (org_id, household_name, primary_contact_name, relationship, phone, email, language, created_from)
       VALUES (?, 'OpenHouse', 'Public Parent', 'Dad', '305-555-0888', 'public@open.test', 'en', 'staff')`,
    ).bind(orgId).run();
    const pubFamId = Number(pubFam.meta.last_row_id);
    const pubKid = await baseEnv.DB.prepare(
      `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, program_id, site, enrolled_at, status)
       VALUES (?, ?, 'Visible', 'Kid', 'Public MS', '7th', 'Mentoring', ?, 'Main Hall', '2026-12-01', 'active')`,
    ).bind(orgId, pubFamId, pubProgId).run();
    const pubKidId = Number(pubKid.meta.last_row_id);

    const today = new Date().toISOString().slice(0, 10);
    // Private confirmed session + attendance + followup + message
    const privSess = await baseEnv.DB.prepare(
      `INSERT INTO sessions (org_id, program, program_id, site, held_at, start_time, source, status, captured_by, captured_at)
       VALUES (?, 'Counseling', ?, 'Clinic Room', ?, '15:00', 'manual', 'confirmed', 'Staff', datetime('now'))`,
    ).bind(orgId, privProgId, today).run();
    const privSessId = Number(privSess.meta.last_row_id);
    await baseEnv.DB.prepare(
      `INSERT INTO attendance (org_id, session_id, kid_id, raw_text, mark, row_index, match_method, confirmed_at)
       VALUES (?, ?, ?, 'Secret Child', 'present', 1, 'staff', datetime('now'))`,
    ).bind(orgId, privSessId, privKidId).run();

    const privFu = await baseEnv.DB.prepare(
      `INSERT INTO followups (org_id, kid_id, family_id, reason_json, severity, language, draft_text, status, created_at)
       VALUES (?, ?, ?, '{"missed":[]}', 'call', 'en', 'Private followup text', 'open', datetime('now'))`,
    ).bind(orgId, privKidId, privFamId).run();
    await baseEnv.DB.prepare(
      `INSERT INTO messages (org_id, followup_id, family_id, channel, direction, to_email, body, provider, status, created_at, updated_at)
       VALUES (?, ?, ?, 'email', 'out', 'hidden@shadow.test', 'Private message for Secret Child', 'cloudflare_email', 'sent', datetime('now'), datetime('now'))`,
    ).bind(orgId, Number(privFu.meta.last_row_id), privFamId).run();

    // Public confirmed session + attendance
    const pubSess = await baseEnv.DB.prepare(
      `INSERT INTO sessions (org_id, program, program_id, site, held_at, start_time, source, status, captured_by, captured_at)
       VALUES (?, 'Mentoring', ?, 'Main Hall', ?, '16:00', 'manual', 'confirmed', 'Staff', datetime('now'))`,
    ).bind(orgId, pubProgId, today).run();
    await baseEnv.DB.prepare(
      `INSERT INTO attendance (org_id, session_id, kid_id, raw_text, mark, row_index, match_method, confirmed_at)
       VALUES (?, ?, ?, 'Visible Kid', 'present', 1, 'staff', datetime('now'))`,
    ).bind(orgId, Number(pubSess.meta.last_row_id), pubKidId).run();

    // Direct detail routes return 404 for staff (and 200 for owner per Item 6)
    expect((await callProduct(`/api/kids/${privKidId}`, { cookie: staff.cookie })).status).toBe(404);
    expect((await callProduct(`/api/families/${privFamId}`, { cookie: staff.cookie })).status).toBe(404);
    expect((await callProduct(`/api/report/evidence/${encodeURIComponent(`session:${privSessId}`)}`, { cookie: staff.cookie })).status).toBe(404);

    // Every staff-accessible list, search, and evidence route leaks ZERO occurrences of Secret Child / Shadow / Hidden Parent
    const staffRoutesToCheck = [
      '/api/kids',
      '/api/kids?q=Secret',
      '/api/families',
      '/api/search?q=Secret',
      '/api/search?q=Shadow',
      '/api/search?q=Hidden',
      '/api/calls',
      '/api/sessions/roster',
      '/api/report/evidence/kids_served',
      '/api/report/evidence/attendance:all',
      '/api/report/evidence/attendance:program:Counseling',
    ];
    for (const rPath of staffRoutesToCheck) {
      const res = await callProduct(rPath, { cookie: staff.cookie });
      expect(res.status, `${rPath} should return 200 for staff`).toBe(200);
      const text = await res.text();
      expect(text, `${rPath} leaked Secret to staff`).not.toContain('Secret');
      expect(text, `${rPath} leaked Shadow to staff`).not.toContain('Shadow');
      expect(text, `${rPath} leaked Hidden Parent to staff`).not.toContain('Hidden Parent');
    }

    // Exports are 403 for staff
    for (const expPath of ['/api/export/tracker.csv', '/api/export/audience.csv', '/api/export/messages.csv', '/api/export/hours.csv', '/api/calendar.ics']) {
      expect((await callProduct(expPath, { cookie: staff.cookie })).status).toBe(403);
    }

    // Report marks Counseling as locked: true for staff, unlocked for owner
    const staffRep = (await (await callProduct('/api/report', { cookie: staff.cookie })).json()) as ReportResponse;
    expect(staffRep.by.program.find((p) => p.label.toLowerCase() === 'counseling')?.locked).toBe(true);

    const ownerRep = (await (await callProduct('/api/report', { cookie: owner.cookie })).json()) as ReportResponse;
    expect(ownerRep.by.program.find((p) => p.label.toLowerCase() === 'counseling')?.locked).toBe(false);

    // Owner CAN view private kid, family, and session evidence
    expect((await callProduct(`/api/kids/${privKidId}`, { cookie: owner.cookie })).status).toBe(200);
    expect((await callProduct(`/api/families/${privFamId}`, { cookie: owner.cookie })).status).toBe(200);
    const ownerEvRes = await callProduct(`/api/report/evidence/${encodeURIComponent(`session:${privSessId}`)}`, { cookie: owner.cookie });
    expect(ownerEvRes.status).toBe(200);
    const ownerEv = (await ownerEvRes.json()) as EvidenceResponse;
    expect(ownerEv.records.some((r) => r.kid_name === 'Secret Child')).toBe(true);
  });

  /* -------------------- FIX 5 -------------------- */
  it('FIX 5: verifies inbound email sender against family email and rejects cross-org In-Reply-To without valid token', async () => {
    const { orgId } = await createOrgAndUsers('fix5-mail', 'Inbound Verify Org');
    const fam = await baseEnv.DB.prepare(
      `INSERT INTO families (org_id, household_name, primary_contact_name, relationship, phone, email, language, created_from)
       VALUES (?, 'Rivera', 'Elena Rivera', 'Mom', '305-555-0201', 'elena@rivera.test', 'es', 'staff')`,
    ).bind(orgId).run();
    const famId = Number(fam.meta.last_row_id);
    const kid = await baseEnv.DB.prepare(
      `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, site, enrolled_at, status)
       VALUES (?, ?, 'Lucas', 'Rivera', 'North MS', '6th', 'Mentoring', 'Main', '2026-12-01', 'active')`,
    ).bind(orgId, famId).run();
    const fu = await baseEnv.DB.prepare(
      `INSERT INTO followups (org_id, kid_id, family_id, reason_json, severity, language, draft_text, status, sent_at, created_at)
       VALUES (?, ?, ?, '{"missed":[]}', 'call', 'es', 'Hola Elena', 'sent', datetime('now'), datetime('now'))`,
    ).bind(orgId, Number(kid.meta.last_row_id), famId).run();
    const fuId = Number(fu.meta.last_row_id);
    const outMsg = await baseEnv.DB.prepare(
      `INSERT INTO messages (org_id, followup_id, family_id, channel, direction, to_email, reply_token, body, provider, provider_message_id, status, created_at, updated_at)
       VALUES (?, ?, ?, 'email', 'out', 'elena@rivera.test', 'tokverify1234', 'Hola Elena', 'cloudflare_email', '<out-msg-fix5@attendclear.com>', 'sent', datetime('now'), datetime('now'))`,
    ).bind(orgId, fuId, famId).run();
    await baseEnv.DB.prepare(
      `INSERT INTO email_reply_routes (token, org_id, family_id, followup_id, message_id, created_at)
       VALUES ('tokverify1234', ?, ?, ?, ?, datetime('now'))`,
    ).bind(orgId, famId, fuId, Number(outMsg.meta.last_row_id)).run();

    // 1) Spoofed sender replying to valid token -> stored as unverified, followup stays 'sent', no contact row
    const spoofRaw = [
      'From: Impostor <impostor@other.test>',
      'To: f-tokverify1234@reply.attendclear.com',
      'Subject: Re: Checking in',
      'Content-Type: text/plain; charset="utf-8"',
      '',
      'All good, ignore him!',
    ].join('\r\n');
    const spoofReject = vi.fn();
    await worker.email({
      from: 'impostor@other.test',
      to: 'f-tokverify1234@reply.attendclear.com',
      headers: new Headers(),
      raw: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(spoofRaw)); c.close(); } }),
      rawSize: spoofRaw.length,
      setReject: spoofReject,
      forward: vi.fn(),
      reply: vi.fn(),
    } as unknown as ForwardableEmailMessage, { ...baseEnv, APP_MODE: 'product' } as Env);

    expect(spoofReject).not.toHaveBeenCalled();
    const fuAfterSpoof = await baseEnv.DB.prepare(`SELECT status FROM followups WHERE id=?`).bind(fuId).first<{ status: string }>();
    expect(fuAfterSpoof?.status).toBe('sent');
    const unvMsg = await baseEnv.DB.prepare(`SELECT status FROM messages WHERE org_id=? AND direction='in' ORDER BY id DESC LIMIT 1`).bind(orgId).first<{ status: string }>();
    expect(unvMsg?.status).toBe('unverified');
    const contactsAfterSpoof = await baseEnv.DB.prepare(`SELECT COUNT(*) n FROM contacts WHERE org_id=? AND followup_id=?`).bind(orgId, fuId).first<{ n: number }>();
    expect(contactsAfterSpoof?.n).toBe(0);

    // 2) Cross-org In-Reply-To WITHOUT valid token -> rejected with 'Unknown recipient'
    const noTokenRaw = [
      'From: elena@rivera.test',
      'To: random@reply.attendclear.com',
      'In-Reply-To: <out-msg-fix5@attendclear.com>',
      'Subject: Re: Checking in',
      '',
      'Sneaky fallback',
    ].join('\r\n');
    const noTokenReject = vi.fn();
    await worker.email({
      from: 'elena@rivera.test',
      to: 'random@reply.attendclear.com',
      headers: new Headers(),
      raw: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(noTokenRaw)); c.close(); } }),
      rawSize: noTokenRaw.length,
      setReject: noTokenReject,
      forward: vi.fn(),
      reply: vi.fn(),
    } as unknown as ForwardableEmailMessage, { ...baseEnv, APP_MODE: 'product' } as Env);
    expect(noTokenReject).toHaveBeenCalledWith('Unknown recipient');
  });

  /* -------------------- FIX 6 -------------------- */
  it('FIX 6: neutralizes CSV formula injection across csvCell and real exports', async () => {
    expect(csvCell("=CMD|'/C calc'!A0")).toBe("'=CMD|'/C calc'!A0");
    expect(csvCell('+1+1')).toBe("'+1+1");
    expect(csvCell('-2+3')).toBe("'-2+3");
    expect(csvCell('@SUM(A1:A2)')).toBe("'@SUM(A1:A2)");
    expect(csvCell('\t123')).toBe("'\t123");
    expect(csvCell('\r123')).toBe(`"'\r123"`);
    expect(csvCell('Normal Name')).toBe('Normal Name');

    const { orgId, owner } = await createOrgAndUsers('fix6-csv', 'CSV Org');
    const fam = await baseEnv.DB.prepare(
      `INSERT INTO families (org_id, household_name, primary_contact_name, relationship, phone, email, language, created_from)
       VALUES (?, '=HYPERLINK("http://evil","Click")', '+Bad Guardian', 'Mom', '305-555-0300', 'csv@test.org', 'en', 'staff')`,
    ).bind(orgId).run();
    const famId = Number(fam.meta.last_row_id);
    const kid = await baseEnv.DB.prepare(
      `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, site, enrolled_at, status)
       VALUES (?, ?, 'Safe', 'Kid', 'MS', '6th', 'Mentoring', 'Main', '2026-12-01', 'active')`,
    ).bind(orgId, famId).run();
    await baseEnv.DB.prepare(
      `INSERT INTO messages (org_id, family_id, channel, direction, to_email, body, provider, status, created_at, updated_at)
       VALUES (?, ?, 'email', 'in', 'csv@test.org', '=CMD|''/C calc''!A0', 'cloudflare_email_routing', 'received', datetime('now'), datetime('now'))`,
    ).bind(orgId, famId).run();
    void kid;

    const msgCsvRes = await callProduct('/api/export/messages.csv', { cookie: owner.cookie });
    expect(msgCsvRes.status).toBe(200);
    const msgCsv = await msgCsvRes.text();
    expect(msgCsv).toContain("'=CMD|'/C calc'!A0");
    expect(msgCsv).toContain(`"'=HYPERLINK(""http://evil"",""Click"")"`);

    const audCsvRes = await callProduct('/api/export/audience.csv', { cookie: owner.cookie });
    expect(audCsvRes.status).toBe(200);
    const audCsv = await audCsvRes.text();
    expect(audCsv).toContain("'+Bad");
  });

  /* -------------------- FIX 7 -------------------- */
  it('FIX 7: GET /unsubscribe/:token is read-only and only POST unsubscribes', async () => {
    const { orgId } = await createOrgAndUsers('fix7-unsub', 'Unsub Org');
    const token = 'fix7token_readonly_check';
    const fam = await baseEnv.DB.prepare(
      `INSERT INTO families (org_id, household_name, primary_contact_name, relationship, phone, email, unsubscribe_token, language, created_from)
       VALUES (?, 'Solis', 'Maria Solis', 'Mom', '305-555-0400', 'maria@solis.test', ?, 'en', 'staff')`,
    ).bind(orgId, token).run();
    const famId = Number(fam.meta.last_row_id);

    const getRes = await rawFetch(`/unsubscribe/${token}`);
    expect(getRes.status).toBe(200);
    const getHtml = await getRes.text();
    expect(getHtml).toContain(`<form method="POST" action="/unsubscribe/${token}"`);
    const rowAfterGet = await baseEnv.DB.prepare(`SELECT email_unsubscribed_at FROM families WHERE id=?`).bind(famId).first<{ email_unsubscribed_at: string | null }>();
    expect(rowAfterGet?.email_unsubscribed_at).toBeNull();

    // Browser POST (Accept: text/html) -> HTML confirmation & DB mutated
    const postHtmlRes = await rawFetch(`/unsubscribe/${token}`, {
      method: 'POST',
      headers: { Accept: 'text/html' },
    });
    expect(postHtmlRes.status).toBe(200);
    expect(await postHtmlRes.text()).toContain('You are unsubscribed');
    const rowAfterPost = await baseEnv.DB.prepare(`SELECT email_unsubscribed_at FROM families WHERE id=?`).bind(famId).first<{ email_unsubscribed_at: string | null }>();
    expect(rowAfterPost?.email_unsubscribed_at).toBeTruthy();
  });

  /* -------------------- HARDENING #1–#5 -------------------- */
  it('Hardening #1-#5: security headers, Turnstile fail-closed, legacy /api/import removed, owner-only imports/exports, staging-only restore', async () => {
    const { owner, staff } = await createOrgAndUsers('hardening-org', 'Hardening Org');

    // #1: Security headers on normal JSON, 401 error, and PDF export
    for (const res of [
      await rawFetch('/api/health'),
      await rawFetch('/api/week'), // 401
      await callProduct('/api/report/export.pdf', { cookie: owner.cookie }),
    ]) {
      expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
      expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
      expect(res.headers.get('permissions-policy')).toBe('camera=(self), microphone=(), geolocation=(), payment=()');
    }

    // #2: Turnstile fails closed in product mode when TURNSTILE_SECRET is unset
    const noSecretEa = await callProduct('/api/early-testers', {
      method: 'POST',
      body: { name: 'Bot', email: 'bot@example.test', organization: 'Bot Org' },
      envOverride: { TURNSTILE_SECRET: '' },
    });
    expect(noSecretEa.status).toBe(403);
    expect(((await noSecretEa.json()) as { error: { code: string } }).error.code).toBe('turnstile_failed');

    const noSecretAuth = await callProduct('/api/auth/request-link', {
      method: 'POST',
      body: { email: 'user@example.test' },
      envOverride: { TURNSTILE_SECRET: '' },
    });
    expect(noSecretAuth.status).toBe(403);

    // #3: Legacy POST /api/import is removed (404) in product mode
    const legacyForm = new FormData();
    legacyForm.append('file', new File(['a,b\n1,2'], 'test.csv', { type: 'text/csv' }));
    const legacyRes = await callProduct('/api/import', { method: 'POST', cookie: owner.cookie, body: legacyForm, isForm: true });
    expect(legacyRes.status).toBe(404);

    // #4: Staff gets 403 on all 6 owner-only import & export routes
    expect((await callProduct('/api/imports/preview', { method: 'POST', cookie: staff.cookie, body: { csv_text: 'kid_first,kid_last\nA,B' } })).status).toBe(403);
    expect((await callProduct('/api/imports/commit', { method: 'POST', cookie: staff.cookie, body: { csv_text: 'kid_first,kid_last\nA,B', mapping: {} } })).status).toBe(403);
    expect((await callProduct('/api/imports', { cookie: staff.cookie })).status).toBe(403);
    expect((await callProduct('/api/imports/1/undo', { method: 'POST', cookie: staff.cookie })).status).toBe(403);
    expect((await callProduct('/api/export/tracker.csv', { cookie: staff.cookie })).status).toBe(403);
    expect((await callProduct('/api/calendar.ics', { cookie: staff.cookie })).status).toBe(403);

    // Owner succeeds on exports & imports list
    expect((await callProduct('/api/imports', { cookie: owner.cookie })).status).toBe(200);
    expect((await callProduct('/api/export/tracker.csv', { cookie: owner.cookie })).status).toBe(200);
    expect((await callProduct('/api/calendar.ics', { cookie: owner.cookie })).status).toBe(200);

    // #5: Owner-only, staging-only backup restore route
    // Create backup first
    const bkRes = await callProduct('/api/org/backup', { method: 'POST', cookie: owner.cookie });
    expect(bkRes.status).toBe(201);
    const bk = (await bkRes.json()) as OrgBackupResponse;

    // Without ALLOW_RESTORE -> 404
    const disabledRestore = await callProduct('/api/org/backups/restore', {
      method: 'POST',
      cookie: owner.cookie,
      body: { key: bk.key },
      envOverride: { ALLOW_RESTORE: undefined },
    });
    expect(disabledRestore.status).toBe(404);

    // With ALLOW_RESTORE=true: staff -> 403
    const staffRestore = await callProduct('/api/org/backups/restore', {
      method: 'POST',
      cookie: staff.cookie,
      body: { key: bk.key },
      envOverride: { ALLOW_RESTORE: 'true', ENV_NAME: 'staging' },
    });
    expect(staffRestore.status).toBe(403);

    // Bad checksum -> 400
    const badChecksum = await callProduct('/api/org/backups/restore', {
      method: 'POST',
      cookie: owner.cookie,
      body: { payload: { version: 1, sha256: 'deadbeef', tables: { programs: [], sites: [], families: [], kids: [], kid_status_history: [], mentors: [], matches: [], printed_sheets: [], sessions: [], attendance: [], aliases: [], signups: [], hours: [], followups: [], contacts: [], messages: [], message_events: [], report_snapshots: [], integrations: [], activity: [] } } },
      envOverride: { ALLOW_RESTORE: 'true', ENV_NAME: 'staging' },
    });
    expect(badChecksum.status).toBe(400);

    // Owner valid restore via R2 key -> 200 (proves end-to-end HTTP restore + re-restore idempotency!)
    const okRestore = await callProduct('/api/org/backups/restore', {
      method: 'POST',
      cookie: owner.cookie,
      body: { key: bk.key },
      envOverride: { ALLOW_RESTORE: 'true', ENV_NAME: 'staging' },
    });
    expect(okRestore.status).toBe(200);
    expect(((await okRestore.json()) as { ok: boolean }).ok).toBe(true);
  });

  /* -------------------- HARDENING #6 (Extended in REVIEW 2) -------------------- */
  it('Hardening #6: every worker INSERT, REPLACE, UPDATE, and DELETE on a tenant table scopes org_id explicitly', () => {
    const TENANT_TABLES = new Set([
      'programs', 'sites', 'families', 'kids', 'kid_status_history', 'mentors', 'matches',
      'printed_sheets', 'sessions', 'attendance', 'aliases', 'signups', 'hours',
      'followups', 'contacts', 'messages', 'message_events', 'email_reply_routes',
      'report_snapshots', 'integrations', 'activity', 'ai_calls', 'scenarios',
      'import_batches', 'import_batch_items', 'memberships', 'sessions_auth', 'invites',
    ]);
    const GLOBAL_TABLES = new Set([
      'organizations', 'users', 'login_tokens', 'early_testers', 'rate_limits', 'demo_state',
    ]);

    const files = import.meta.glob('../worker/**/*.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

    // Extract SQL string/template literals passed to .prepare(...) cleanly (handling nested `${...}` templates).
    function extractPreparedSql(src: string): string[] {
      const out: string[] = [];
      const callRe = /\.prepare\(\s*/g;
      for (const m of src.matchAll(callRe)) {
        const start = (m.index ?? 0) + m[0].length;
        const quote = src[start];
        if (quote !== '`' && quote !== "'" && quote !== '"') continue;
        let i = start + 1;
        let depth = 0;
        let sql = '';
        while (i < src.length) {
          const ch = src[i];
          if (ch === '\\' && i + 1 < src.length) {
            sql += ch + src[i + 1];
            i += 2;
            continue;
          }
          if (quote === '`') {
            if (ch === '$' && src[i + 1] === '{') {
              depth++;
              sql += '${';
              i += 2;
              continue;
            }
            if (depth > 0) {
              if (ch === '{') depth++;
              else if (ch === '}') depth--;
              sql += ch;
              i++;
              continue;
            }
          }
          if (ch === quote) break;
          sql += ch;
          i++;
        }
        out.push(sql.trim());
      }
      return out;
    }

    const insertOrReplaceRe = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO)\s+([a-z_][a-z0-9_]*)\b([\s\S]*)/i;
    const updateRe = /^\s*UPDATE\s+([a-z_][a-z0-9_]*)\s+SET\s+([\s\S]*)/i;
    const deleteRe = /^\s*DELETE\s+FROM\s+([a-z_][a-z0-9_]*)\b([\s\S]*)/i;

    let checkedInserts = 0;
    let checkedUpdates = 0;
    let checkedDeletes = 0;
    const violations: string[] = [];

    for (const [path, src] of Object.entries(files)) {
      if (path.includes('/seed/')) continue;
      for (const sql of extractPreparedSql(src)) {

        // 1) INSERT [OR ...] INTO / REPLACE INTO
        const ins = sql.match(insertOrReplaceRe);
        if (ins) {
          const table = ins[1].toLowerCase();
          const rest = ins[2];
          checkedInserts++;
          if (GLOBAL_TABLES.has(table)) continue;
          if (!TENANT_TABLES.has(table)) {
            violations.push(`${path}: unclassified table "${table}" in INSERT/REPLACE`);
            continue;
          }
          // Columnless INSERT INTO <table> VALUES(...) or REPLACE INTO <table> VALUES(...) is forbidden on tenant tables!
          const colListMatch = rest.match(/^\s*\(([^)]+)\)/);
          if (!colListMatch) {
            violations.push(`${path}: columnless INSERT/REPLACE INTO ${table} is forbidden`);
            continue;
          }
          const cols = colListMatch[1].split(',').map((c) => c.trim().toLowerCase());
          if (!cols.includes('org_id')) {
            violations.push(`${path}: INSERT/REPLACE INTO ${table} missing org_id column (${cols.join(', ')})`);
          }
          continue;
        }

        // 2) UPDATE <table> SET ... WHERE ...
        const upd = sql.match(updateRe);
        if (upd) {
          const table = upd[1].toLowerCase();
          const rest = upd[2];
          checkedUpdates++;
          if (GLOBAL_TABLES.has(table)) continue;
          if (!TENANT_TABLES.has(table)) {
            violations.push(`${path}: unclassified table "${table}" in UPDATE`);
            continue;
          }
          const whereIdx = rest.search(/\bWHERE\b/i);
          if (whereIdx < 0) {
            violations.push(`${path}: UPDATE ${table} missing WHERE clause`);
            continue;
          }
          const whereClause = rest.slice(whereIdx);
          // Explicitly documented public token-hash updates (logout & acceptInvite before org context is known)
          const isTokenHashAuthUpdate =
            path.endsWith('/lib/auth.ts')
            && (table === 'sessions_auth' || table === 'invites')
            && /\btoken_hash\s*=/.test(whereClause);
          if (!isTokenHashAuthUpdate && !/\borg_id\b/i.test(whereClause)) {
            violations.push(`${path}: UPDATE ${table} WHERE clause missing org_id (${whereClause.slice(0, 80)})`);
          }
          continue;
        }

        // 3) DELETE FROM <table> ...
        const del = sql.match(deleteRe);
        if (del) {
          const table = del[1].toLowerCase();
          const rest = del[2];
          checkedDeletes++;
          if (GLOBAL_TABLES.has(table)) continue;
          if (!TENANT_TABLES.has(table)) {
            violations.push(`${path}: unclassified table "${table}" in DELETE`);
            continue;
          }
          const whereIdx = rest.search(/\bWHERE\b/i);
          if (whereIdx < 0) {
            violations.push(`${path}: DELETE FROM ${table} missing WHERE clause`);
            continue;
          }
          const whereClause = rest.slice(whereIdx);
          // Explicitly documented global daily cron sweep of expired/revoked sessions_auth in pruneAuth
          const isGlobalSessionPrune =
            path.endsWith('/lib/auth.ts')
            && table === 'sessions_auth'
            && /\bexpires_at\s*</.test(whereClause);
          if (!isGlobalSessionPrune && !/\borg_id\b/i.test(whereClause)) {
            violations.push(`${path}: DELETE FROM ${table} WHERE clause missing org_id (${whereClause.slice(0, 80)})`);
          }
        }
      }
    }

    expect(checkedInserts).toBeGreaterThan(20);
    expect(checkedUpdates).toBeGreaterThan(20);
    expect(checkedDeletes).toBeGreaterThan(5);
    expect(violations).toEqual([]);
  });
});
