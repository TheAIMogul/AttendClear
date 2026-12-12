// M5: Printable letter-size attendance sheets with QR codes, QR parser/encoder, session roster loader,
// and no-photo manual tap attendance (100% org-scoped).
import type {
  CreatePrintableSheetRequest, ManualAttendanceRequest, ManualAttendanceResponse, Mark, PrintableSheet, PrintableSheetRow, RosterKidItem,
} from '../../shared/types';
import { refreshFollowups } from './followups';
import { ensureProgram, ensureSite, getOrg } from './org';
import { isProgramPrivate, notPrivateKidSql, privateProgramKeys } from './privacy';
import { type Env, HttpError, isDemo, nowISO, shortSite, todayISO } from './util';

type Row = Record<string, any>;

export interface ParsedQr {
  orgId: number;
  sheetId: number;
  programId: number | null;
  siteId: number | null;
  heldAt: string;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function shortCode(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let out = 'AC-';
  for (const b of bytes) out += CODE_CHARS[b % CODE_CHARS.length];
  return out;
}

export function encodeQrPayload(p: ParsedQr): string {
  return `AC1|o=${p.orgId}|sh=${p.sheetId}|p=${p.programId ?? 0}|s=${p.siteId ?? 0}|d=${p.heldAt}`;
}

export function parseQrPayload(raw: string | null | undefined): ParsedQr | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('AC1|')) return null;
  const parts = trimmed.split('|').slice(1);
  const map = new Map<string, string>();
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) return null;
    map.set(part.slice(0, eq), part.slice(eq + 1));
  }
  const orgId = Number(map.get('o'));
  const sheetId = Number(map.get('sh'));
  const programIdRaw = Number(map.get('p') ?? '0');
  const siteIdRaw = Number(map.get('s') ?? '0');
  const heldAt = map.get('d') || '';
  if (!Number.isInteger(orgId) || orgId <= 0) return null;
  if (!Number.isInteger(sheetId) || sheetId <= 0) return null;
  if (!Number.isInteger(programIdRaw) || programIdRaw < 0) return null;
  if (!Number.isInteger(siteIdRaw) || siteIdRaw < 0) return null;
  if (!ISO_DATE_RE.test(heldAt)) return null;
  return {
    orgId,
    sheetId,
    programId: programIdRaw > 0 ? programIdRaw : null,
    siteId: siteIdRaw > 0 ? siteIdRaw : null,
    heldAt,
  };
}

function hydrateSheet(orgName: string, r: Row, rowsOverride?: PrintableSheetRow[]): PrintableSheet {
  const rows: PrintableSheetRow[] = rowsOverride ?? JSON.parse(r.roster_json || '[]');
  return {
    id: r.id,
    code: r.code,
    qr_payload: encodeQrPayload({
      orgId: r.org_id,
      sheetId: r.id,
      programId: r.program_id ?? null,
      siteId: r.site_id ?? null,
      heldAt: r.held_at,
    }),
    org_name: orgName,
    program_id: r.program_id ?? null,
    program: r.program,
    site_id: r.site_id ?? null,
    site: r.site,
    held_at: r.held_at,
    facilitator_name: r.facilitator_name ?? null,
    rows,
    blank_rows: r.blank_rows ?? 6,
    created_at: r.created_at,
  };
}

/** Filters out any roster_json entries whose kid is currently in a private program (when caller may not see private programs). */
async function filterRosterRows(
  env: Env,
  orgId: number,
  rows: PrintableSheetRow[],
  includePrivate: boolean,
): Promise<PrintableSheetRow[]> {
  if (includePrivate || rows.length === 0) return rows;
  const kidIds = [...new Set(rows.map((x) => x.kid_id).filter((id) => Number.isInteger(id) && id > 0))];
  if (kidIds.length === 0) return rows;
  const ph = kidIds.map(() => '?').join(',');
  const privateKids = (await env.DB.prepare(
    `SELECT k.id FROM kids k WHERE k.org_id = ? AND k.id IN (${ph}) AND NOT (${notPrivateKidSql('k')})`,
  ).bind(orgId, ...kidIds).all()).results as { id: number }[];
  if (privateKids.length === 0) return rows;
  const hidden = new Set(privateKids.map((k) => k.id));
  return rows.filter((r) => !hidden.has(r.kid_id));
}

export async function createPrintableSheet(
  env: Env,
  orgId: number,
  body: CreatePrintableSheetRequest,
  staffName?: string,
  includePrivate = false,
): Promise<PrintableSheet> {
  const org = await getOrg(env, orgId);
  const heldAt = body.held_at?.trim() || todayISO(env, org.time_zone);
  if (!ISO_DATE_RE.test(heldAt)) {
    throw new HttpError(400, 'invalid_date', 'Choose a valid session date.');
  }

  // Resolve program (verify ownership if program_id given)
  let programId: number | null = null;
  let programName: string;
  if (body.program_id !== undefined && body.program_id !== null) {
    const p = await env.DB.prepare(`SELECT id, name FROM programs WHERE id = ? AND org_id = ?`)
      .bind(Number(body.program_id), orgId).first<{ id: number; name: string }>();
    if (!p) throw new HttpError(404, 'no_program', 'That program does not exist.');
    if (!includePrivate && (await isProgramPrivate(env, orgId, p.id, p.name))) {
      throw new HttpError(404, 'no_program', 'That program does not exist.');
    }
    programId = p.id;
    programName = p.name;
  } else if (body.program?.trim()) {
    if (!includePrivate && (await isProgramPrivate(env, orgId, null, body.program))) {
      throw new HttpError(404, 'no_program', 'That program does not exist.');
    }
    const p = await ensureProgram(env, orgId, body.program);
    programId = p.id;
    programName = p.name;
  } else {
    const first = await env.DB.prepare(
      `SELECT id, name FROM programs WHERE org_id = ? AND archived_at IS NULL${includePrivate ? '' : ' AND is_private = 0'} ORDER BY id ASC LIMIT 1`,
    ).bind(orgId).first<{ id: number; name: string }>();
    if (!first) throw new HttpError(400, 'missing_program', 'Choose a program for this sheet.');
    programId = first.id;
    programName = first.name;
  }

  // Resolve site (verify ownership if site_id given)
  let siteId: number | null = null;
  let siteName = '';
  if (body.site_id !== undefined && body.site_id !== null) {
    const st = await env.DB.prepare(`SELECT id, name FROM sites WHERE id = ? AND org_id = ?`)
      .bind(Number(body.site_id), orgId).first<{ id: number; name: string }>();
    if (!st) throw new HttpError(404, 'no_site', 'That site does not exist.');
    siteId = st.id;
    siteName = st.name;
  } else if (body.site?.trim()) {
    const st = await ensureSite(env, orgId, body.site);
    siteId = st.id;
    siteName = st.name;
  } else {
    const firstSite = await env.DB.prepare(`SELECT id, name FROM sites WHERE org_id = ? AND archived_at IS NULL ORDER BY id ASC LIMIT 1`)
      .bind(orgId).first<{ id: number; name: string }>();
    siteId = firstSite?.id ?? null;
    siteName = firstSite?.name ?? 'Main site';
  }

  // Fetch active kids matching org + program (+ site if set; fall back to program-only if site has 0 kids)
  const privKidClause = includePrivate ? '' : ` AND ${notPrivateKidSql('k')}`;
  const progKids = (await env.DB.prepare(
    `SELECT k.id, k.first_name, k.last_name, k.site_id, k.site
     FROM kids k
     WHERE k.org_id = ? AND k.status != 'exited'${privKidClause}
       AND (k.program_id = ? OR lower(k.program) = lower(?))
     ORDER BY k.last_name, k.first_name`,
  ).bind(orgId, programId, programName).all()).results as Row[];

  let chosen = progKids;
  if (siteId || siteName) {
    const bySite = progKids.filter((k) => (siteId && k.site_id === siteId) || (siteName && String(k.site || '').toLowerCase() === siteName.toLowerCase()));
    if (bySite.length > 0) chosen = bySite;
  }

  const rows: PrintableSheetRow[] = chosen.map((k, idx) => ({
    row_index: idx + 1,
    kid_id: k.id,
    name: `${k.first_name} ${k.last_name}`.trim(),
  }));

  const blankRows = Math.min(20, Math.max(0, Number.isFinite(Number(body.blank_rows)) ? Number(body.blank_rows) : 6));
  const facilitator = body.facilitator_name ? String(body.facilitator_name).trim().slice(0, 80) || null : null;
  const actor = staffName?.trim() || (isDemo(env) ? env.STAFF_NAME : 'Staff');
  const now = nowISO(env, org.time_zone);

  let code = shortCode();
  for (let i = 0; i < 6; i++) {
    const clash = await env.DB.prepare(`SELECT 1 FROM printed_sheets WHERE code = ?`).bind(code).first();
    if (!clash) break;
    code = shortCode();
  }

  const ins = await env.DB.prepare(
    `INSERT INTO printed_sheets (org_id, code, program_id, program, site_id, site, held_at, facilitator_name, roster_json, blank_rows, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(orgId, code, programId, programName, siteId, siteName, heldAt, facilitator, JSON.stringify(rows), blankRows, actor, now).run();

  const saved = await env.DB.prepare(`SELECT * FROM printed_sheets WHERE id = ? AND org_id = ?`).bind(ins.meta.last_row_id, orgId).first<Row>();
  return hydrateSheet(org.name, saved!);
}

export async function listPrintableSheets(env: Env, orgId: number, includePrivate = false): Promise<PrintableSheet[]> {
  const org = await getOrg(env, orgId);
  const rows = (await env.DB.prepare(
    `SELECT * FROM printed_sheets WHERE org_id = ? ORDER BY held_at DESC, id DESC LIMIT 30`,
  ).bind(orgId).all()).results as Row[];
  if (includePrivate) return rows.map((r) => hydrateSheet(org.name, r));

  const priv = await privateProgramKeys(env, orgId);
  const out: PrintableSheet[] = [];
  for (const r of rows) {
    if (priv.isPrivate(r.program_id, r.program)) continue;
    const rawRoster: PrintableSheetRow[] = JSON.parse(r.roster_json || '[]');
    const filtered = await filterRosterRows(env, orgId, rawRoster, false);
    out.push(hydrateSheet(org.name, r, filtered));
  }
  return out;
}

export async function getPrintableSheet(env: Env, orgId: number, id: number, includePrivate = false): Promise<PrintableSheet> {
  const org = await getOrg(env, orgId);
  const r = await env.DB.prepare(`SELECT * FROM printed_sheets WHERE id = ? AND org_id = ?`).bind(id, orgId).first<Row>();
  if (!r) throw new HttpError(404, 'no_printed_sheet', 'That printable sheet does not exist.');
  if (!includePrivate && (await isProgramPrivate(env, orgId, r.program_id, r.program))) {
    throw new HttpError(404, 'no_printed_sheet', 'That printable sheet does not exist.');
  }
  const rawRoster: PrintableSheetRow[] = JSON.parse(r.roster_json || '[]');
  const filtered = await filterRosterRows(env, orgId, rawRoster, includePrivate);
  return hydrateSheet(org.name, r, filtered);
}

export async function getSessionRoster(
  env: Env,
  orgId: number,
  params: { program_id?: number; site_id?: number } = {},
  includePrivate = false,
): Promise<RosterKidItem[]> {
  let programName: string | null = null;
  if (params.program_id) {
    const p = await env.DB.prepare(`SELECT id, name FROM programs WHERE id = ? AND org_id = ?`)
      .bind(params.program_id, orgId).first<{ id: number; name: string }>();
    if (!p) throw new HttpError(404, 'no_program', 'That program does not exist.');
    if (!includePrivate && (await isProgramPrivate(env, orgId, p.id, p.name))) {
      throw new HttpError(404, 'no_program', 'That program does not exist.');
    }
    programName = p.name;
  }
  let siteName: string | null = null;
  if (params.site_id) {
    const st = await env.DB.prepare(`SELECT id, name FROM sites WHERE id = ? AND org_id = ?`)
      .bind(params.site_id, orgId).first<{ id: number; name: string }>();
    if (!st) throw new HttpError(404, 'no_site', 'That site does not exist.');
    siteName = st.name;
  }

  const privKidClause = includePrivate ? '' : ` AND ${notPrivateKidSql('k')}`;
  let rows = (await env.DB.prepare(
    `SELECT k.id, k.first_name, k.last_name, k.grade, k.school, k.program, k.program_id, k.site, k.site_id
     FROM kids k
     WHERE k.org_id = ? AND k.status != 'exited'${privKidClause}
     ORDER BY k.last_name, k.first_name`,
  ).bind(orgId).all()).results as Row[];

  if (params.program_id && programName) {
    rows = rows.filter((k) => k.program_id === params.program_id || String(k.program || '').toLowerCase() === programName!.toLowerCase());
  }
  if (params.site_id && siteName) {
    rows = rows.filter((k) => k.site_id === params.site_id || String(k.site || '').toLowerCase() === siteName!.toLowerCase());
  }

  return rows.map((k) => ({
    id: k.id,
    first_name: k.first_name,
    last_name: k.last_name,
    name: `${k.first_name} ${k.last_name}`.trim(),
    grade: k.grade || '',
    school: k.school || '',
    program: k.program || '',
    program_id: k.program_id ?? null,
    site: k.site || '',
    site_id: k.site_id ?? null,
  }));
}

export async function createManualSession(
  env: Env,
  orgId: number,
  body: ManualAttendanceRequest,
  staffName?: string,
  includePrivate = false,
): Promise<ManualAttendanceResponse> {
  const t0 = Date.now();
  const org = await getOrg(env, orgId);
  const heldAt = body.held_at?.trim() || todayISO(env, org.time_zone);
  if (!ISO_DATE_RE.test(heldAt)) throw new HttpError(400, 'invalid_date', 'Choose a valid session date.');
  if (!Array.isArray(body.rows) || body.rows.length === 0) {
    throw new HttpError(400, 'no_rows', 'Mark attendance for at least one child before saving.');
  }

  // Validate marks
  const validMarks = new Set<Mark>(['present', 'absent', 'unclear']);
  for (const r of body.rows) {
    if (!Number.isInteger(Number(r.kid_id)) || Number(r.kid_id) <= 0) {
      throw new HttpError(400, 'invalid_kid', 'Invalid child in attendance list.');
    }
    if (!validMarks.has(r.mark)) {
      throw new HttpError(400, 'invalid_mark', 'Mark must be present, absent, or unclear.');
    }
  }

  // Verify every kid_id belongs to orgId (and is visible to caller)
  const uniqueKidIds = [...new Set(body.rows.map((r) => Number(r.kid_id)))];
  const ph = uniqueKidIds.map(() => '?').join(',');
  const privKidClause = includePrivate ? '' : ` AND ${notPrivateKidSql('k')}`;
  const ownedKids = (await env.DB.prepare(
    `SELECT k.id, k.first_name, k.last_name FROM kids k WHERE k.org_id = ? AND k.id IN (${ph})${privKidClause}`,
  ).bind(orgId, ...uniqueKidIds).all()).results as { id: number; first_name: string; last_name: string }[];
  if (ownedKids.length !== uniqueKidIds.length) {
    throw new HttpError(404, 'no_kid', 'One or more kids do not belong to this organization.');
  }
  const kidNameMap = new Map(ownedKids.map((k) => [k.id, `${k.first_name} ${k.last_name}`.trim()]));

  // Verify program & site
  let programId: number | null = null;
  let programName: string;
  if (body.program_id !== undefined && body.program_id !== null) {
    const p = await env.DB.prepare(`SELECT id, name FROM programs WHERE id = ? AND org_id = ?`)
      .bind(Number(body.program_id), orgId).first<{ id: number; name: string }>();
    if (!p) throw new HttpError(404, 'no_program', 'That program does not exist.');
    if (!includePrivate && (await isProgramPrivate(env, orgId, p.id, p.name))) {
      throw new HttpError(404, 'no_program', 'That program does not exist.');
    }
    programId = p.id;
    programName = p.name;
  } else if (body.program?.trim()) {
    if (!includePrivate && (await isProgramPrivate(env, orgId, null, body.program))) {
      throw new HttpError(404, 'no_program', 'That program does not exist.');
    }
    const p = await ensureProgram(env, orgId, body.program);
    programId = p.id;
    programName = p.name;
  } else {
    const first = await env.DB.prepare(
      `SELECT id, name FROM programs WHERE org_id = ? AND archived_at IS NULL${includePrivate ? '' : ' AND is_private = 0'} ORDER BY id ASC LIMIT 1`,
    ).bind(orgId).first<{ id: number; name: string }>();
    if (first) {
      programId = first.id;
      programName = first.name;
    } else {
      const p = await ensureProgram(env, orgId, 'General');
      programId = p.id;
      programName = p.name;
    }
  }

  let siteId: number | null = null;
  let siteName = '';
  if (body.site_id !== undefined && body.site_id !== null) {
    const st = await env.DB.prepare(`SELECT id, name FROM sites WHERE id = ? AND org_id = ?`)
      .bind(Number(body.site_id), orgId).first<{ id: number; name: string }>();
    if (!st) throw new HttpError(404, 'no_site', 'That site does not exist.');
    siteId = st.id;
    siteName = st.name;
  } else if (body.site?.trim()) {
    const st = await ensureSite(env, orgId, body.site);
    siteId = st.id;
    siteName = st.name;
  }

  let facId: number | null = null;
  if (body.facilitator_mentor_id !== undefined && body.facilitator_mentor_id !== null) {
    const m = await env.DB.prepare(`SELECT id FROM mentors WHERE id = ? AND org_id = ?`)
      .bind(Number(body.facilitator_mentor_id), orgId).first<{ id: number }>();
    if (!m) throw new HttpError(404, 'no_mentor', 'That mentor does not exist.');
    facId = m.id;
  }

  const now = nowISO(env, org.time_zone);
  const actor = staffName?.trim() || (isDemo(env) ? env.STAFF_NAME : 'Staff');
  const sessIns = await env.DB.prepare(
    `INSERT INTO sessions (org_id, program, program_id, site, site_id, held_at, start_time, facilitator_mentor_id, source, header_confidence, status, captured_by, captured_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, '16:00', ?, 'manual', 1.0, 'confirmed', ?, ?, ?)`,
  ).bind(orgId, programName, programId, siteName || 'Main site', siteId, heldAt, facId, actor, now, now).run();
  const sessionId = Number(sessIns.meta.last_row_id);

  let present = 0;
  let absent = 0;
  let unclear = 0;
  const stmts: D1PreparedStatement[] = [];
  body.rows.forEach((r, idx) => {
    const kidId = Number(r.kid_id);
    if (r.mark === 'present') present++;
    else if (r.mark === 'absent') absent++;
    else unclear++;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO attendance (org_id, session_id, kid_id, raw_text, mark, row_index, match_probability, match_method, confirmed_at)
         VALUES (?, ?, ?, ?, ?, ?, 1.0, 'staff', ?)`,
      ).bind(orgId, sessionId, kidId, kidNameMap.get(kidId) ?? '', r.mark, idx + 1, now),
    );
  });
  for (let i = 0; i < stmts.length; i += 80) await env.DB.batch(stmts.slice(i, i + 80));

  const fu = await refreshFollowups(env, orgId, uniqueKidIds, { staffName: actor });
  await env.DB.prepare(
    `INSERT INTO activity (org_id, kind, text, bold, link, at) VALUES (?, 'read', ?, ?, ?, ?)`,
  ).bind(
    orgId,
    `${actor} took attendance for ${programName}${siteName ? ` at ${shortSite(env, siteName)}` : ''} (${present} here, ${absent} missed)`,
    `${present} here`,
    `/report?ev=session:${sessionId}`,
    now,
  ).run();

  return {
    session_id: sessionId,
    attendance_written: present + absent + unclear,
    present,
    absent,
    unclear,
    followups: { created: fu.created, updated: fu.updated },
    ms: Date.now() - t0,
  };
}
