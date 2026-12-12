// Basic roster CRUD: create kid (linking to existing org family or creating a new one) and soft-exit with full history.
import type { CreateKidRequest, CreateKidResponse, EditResponse, Lang } from '../../shared/types';
import { SUPPORTED_LANGUAGE_CODES } from '../../shared/languages';
import { liveSummary } from './edits';
import { ensureProgram, ensureSite, getOrg } from './org';
import { isFamilyPrivateOnly, isProgramPrivate } from './privacy';
import { type Env, HttpError, isDemo, normalize, nowISO, todayISO } from './util';

export async function createKid(
  env: Env,
  orgId: number,
  body: CreateKidRequest,
  staffName?: string,
  includePrivate = false,
): Promise<CreateKidResponse> {
  const first = String(body.first_name || '').trim().slice(0, 80);
  const last = String(body.last_name || '').trim().slice(0, 80);
  if (!first || !last) {
    throw new HttpError(400, 'missing_name', 'Enter the child\'s first and last name.');
  }

  const org = await getOrg(env, orgId);
  const now = nowISO(env, org.time_zone);
  const today = todayISO(env, org.time_zone);

  // Resolve program FIRST before creating any family record, so private-program denials leave no orphan rows
  let programId: number | null = null;
  let programName: string;
  if (body.program_id !== undefined && body.program_id !== null) {
    const p = await env.DB.prepare(`SELECT id, name FROM programs WHERE id = ? AND org_id = ?`).bind(Number(body.program_id), orgId).first<{ id: number; name: string }>();
    if (!p) throw new HttpError(404, 'no_program', 'That program does not exist.');
    if (!includePrivate && (await isProgramPrivate(env, orgId, p.id, p.name))) {
      throw new HttpError(403, 'owner_only', 'Only organization owners can add a child to a private program.');
    }
    programId = p.id;
    programName = p.name;
  } else if (body.program?.trim()) {
    if (!includePrivate && (await isProgramPrivate(env, orgId, null, body.program))) {
      throw new HttpError(403, 'owner_only', 'Only organization owners can add a child to a private program.');
    }
    const p = await ensureProgram(env, orgId, body.program);
    programId = p.id;
    programName = p.name;
  } else {
    const firstProg = await env.DB.prepare(
      `SELECT id, name FROM programs WHERE org_id = ? AND archived_at IS NULL${includePrivate ? '' : ' AND is_private = 0'} ORDER BY id ASC LIMIT 1`,
    ).bind(orgId).first<{ id: number; name: string }>();
    if (firstProg) {
      programId = firstProg.id;
      programName = firstProg.name;
    } else {
      const p = await ensureProgram(env, orgId, 'General');
      programId = p.id;
      programName = p.name;
    }
  }

  // Resolve family (either existing in org or create a new family)
  let familyId: number;
  let familyName: string;
  if (body.family_id !== undefined && body.family_id !== null) {
    const fam = await env.DB.prepare(
      `SELECT id, household_name FROM families WHERE id = ? AND org_id = ?`,
    ).bind(Number(body.family_id), orgId).first<{ id: number; household_name: string }>();
    if (!fam) throw new HttpError(404, 'no_family', 'That family does not exist.');
    if (!includePrivate && (await isFamilyPrivateOnly(env, orgId, fam.id))) {
      throw new HttpError(404, 'no_family', 'That family does not exist.');
    }
    familyId = fam.id;
    familyName = fam.household_name;
  } else {
    const guardian = String(body.guardian_name || '').trim().slice(0, 120);
    const household = String(body.household_name || last || first).trim().slice(0, 120);
    if (!guardian) {
      throw new HttpError(400, 'missing_guardian', 'Choose an existing family or enter a guardian name.');
    }
    const lang: Lang = SUPPORTED_LANGUAGE_CODES.has(String(body.language || 'en')) ? (body.language as Lang) : 'en';
    const email = body.guardian_email ? String(body.guardian_email).trim().toLowerCase().slice(0, 200) || null : null;
    const phone = body.guardian_phone ? String(body.guardian_phone).trim().slice(0, 40) || null : null;
    const rel = String(body.relationship || 'Guardian').trim().slice(0, 40);
    const hood = body.neighborhood ? String(body.neighborhood).trim().slice(0, 80) || null : null;

    const famIns = await env.DB.prepare(
      `INSERT INTO families (org_id, household_name, primary_contact_name, relationship, phone, email, language, neighborhood, created_from, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'staff', ?)`,
    ).bind(orgId, household, guardian, rel, phone, email, lang, hood, now).run();
    familyId = Number(famIns.meta.last_row_id);
    familyName = household;
    await env.DB.prepare(
      `INSERT OR IGNORE INTO aliases (org_id, entity, entity_id, raw_text, normalized, source, probability, first_seen_at)
       VALUES (?, 'family', ?, ?, ?, 'record', 1, ?)`,
    ).bind(orgId, familyId, guardian, normalize(guardian), now).run();
  }

  // Resolve site
  let siteId: number | null = null;
  let siteName = '';
  if (body.site_id !== undefined && body.site_id !== null) {
    const st = await env.DB.prepare(`SELECT id, name FROM sites WHERE id = ? AND org_id = ?`).bind(Number(body.site_id), orgId).first<{ id: number; name: string }>();
    if (!st) throw new HttpError(404, 'no_site', 'That site does not exist.');
    siteId = st.id;
    siteName = st.name;
  } else if (body.site?.trim()) {
    const st = await ensureSite(env, orgId, body.site);
    siteId = st.id;
    siteName = st.name;
  }

  const preferred = body.preferred_name ? String(body.preferred_name).trim().slice(0, 60) || null : null;
  const grade = String(body.grade || '').trim().slice(0, 20);
  const school = String(body.school || '').trim().slice(0, 100);

  const kidIns = await env.DB.prepare(
    `INSERT INTO kids (org_id, family_id, first_name, last_name, preferred_name, school, grade, program, program_id, site, site_id, enrolled_at, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
  ).bind(orgId, familyId, first, last, preferred, school, grade, programName, programId, siteName, siteId, today, now).run();
  const kidId = Number(kidIns.meta.last_row_id);

  const kidName = `${first} ${last}`;
  const actor = staffName?.trim() || (isDemo(env) ? env.STAFF_NAME : 'Staff');
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO aliases (org_id, entity, entity_id, raw_text, normalized, source, probability, first_seen_at)
       VALUES (?, 'kid', ?, ?, ?, 'record', 1, ?)`,
    ).bind(orgId, kidId, kidName, normalize(kidName), now),
    env.DB.prepare(
      `INSERT INTO activity (org_id, kind, text, bold, link, at) VALUES (?, 'signup', ?, ?, ?, ?)`,
    ).bind(orgId, `${actor} added ${kidName} to ${programName}`, kidName, `/people/kids/${kidId}`, now),
  ]);

  return { kid_id: kidId, family_id: familyId, kid_name: kidName, family_name: familyName };
}

export async function exitKid(
  env: Env,
  orgId: number,
  kidId: number,
  note?: string,
  staffName?: string,
  includePrivate = false,
): Promise<EditResponse> {
  const t0 = Date.now();
  const org = await getOrg(env, orgId);
  const kid = await env.DB.prepare(`SELECT * FROM kids WHERE id = ? AND org_id = ?`).bind(kidId, orgId).first<Record<string, any>>();
  if (!kid) throw new HttpError(404, 'no_kid', 'No such kid.');
  if (!includePrivate && (await isProgramPrivate(env, orgId, kid.program_id, kid.program))) {
    throw new HttpError(404, 'no_kid', 'No such kid.');
  }

  const before = await liveSummary(env, orgId, includePrivate);
  const now = nowISO(env, org.time_zone);
  const today = todayISO(env, org.time_zone);
  const actor = staffName?.trim() || (isDemo(env) ? env.STAFF_NAME : 'Staff');
  const reason = note?.trim() ? note.trim().slice(0, 300) : `Exited by ${actor}`;

  await env.DB.batch([
    env.DB.prepare(`UPDATE kids SET status = 'exited' WHERE id = ? AND org_id = ?`).bind(kidId, orgId),
    env.DB.prepare(
      `INSERT INTO kid_status_history (org_id, kid_id, from_status, to_status, from_school, to_school, changed_at, note)
       VALUES (?, ?, ?, 'exited', ?, ?, ?, ?)`,
    ).bind(orgId, kidId, kid.status, kid.school, kid.school, today, reason),
    env.DB.prepare(
      `UPDATE followups SET status = 'closed', closed_at = ?, updated_at = ? WHERE org_id = ? AND kid_id = ? AND status = 'open'`,
    ).bind(now, now, orgId, kidId),
    env.DB.prepare(
      `INSERT INTO activity (org_id, kind, text, bold, link, at) VALUES (?, 'alias', ?, ?, ?, ?)`,
    ).bind(orgId, `${actor} marked ${kid.first_name} ${kid.last_name} as exited (history kept)`, `${kid.first_name} ${kid.last_name}`, `/people/kids/${kidId}`, now),
  ]);

  const after = await liveSummary(env, orgId, includePrivate);
  const changes: EditResponse['changes'] = [
    { kind: 'kid', label: `${kid.first_name} ${kid.last_name} status`, from: kid.status, to: 'exited', href: `/people/kids/${kidId}` },
  ];
  if (before.calls_open !== after.calls_open) {
    changes.push({ kind: 'calls', label: 'Families to call', from: String(before.calls_open), to: String(after.calls_open), href: '/calls' });
  }
  return { ok: true, changes, ms: Date.now() - t0 };
}
