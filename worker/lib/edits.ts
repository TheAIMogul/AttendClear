// Inline edits. Each one re-scores follow-ups for the kids involved and returns a diff of what else changed
// across the app (Calls, Today, Report, the kid, the family), so the UI can show the ripple.
import type { EditResponse, Lang, LiveSummary, Mark, Ripple, Severity } from '../../shared/types';
import { refreshFollowups } from './followups';
import { getOrg } from './org';
import { currentQuarter } from './periods';
import { isFamilyPrivateOnly, isKidPrivate, isProgramPrivate, isSessionPrivate, notPrivateKidSql, notPrivateOnlyFamilySql, privateProgramKeys } from './privacy';
import { type Env, HttpError, isDemo, normalize, nowISO, shortSite, todayISO, LANG_NAME } from './util';
import { report } from './views';

type Row = Record<string, any>;

export async function liveSummary(env: Env, orgId: number, includePrivate = false): Promise<LiveSummary> {
  const org = await getOrg(env, orgId);
  const privKidClause = includePrivate ? '' : ` AND ${notPrivateKidSql('k')}`;
  const c = (await env.DB.prepare(
    `SELECT SUM(fu.status='open' AND fu.severity IN ('call','urgent')) open,
            SUM(fu.status='open' AND fu.severity='urgent') urgent,
            SUM(fu.status='open' AND fu.severity='watch') watch
     FROM followups fu
     JOIN kids k ON k.id=fu.kid_id AND k.org_id=fu.org_id
     WHERE fu.org_id=?${privKidClause}`,
  ).bind(orgId).first()) as Row;
  const r = await report(env, orgId, {}, includePrivate);
  const al = (await env.DB.prepare(`SELECT COUNT(*) n FROM aliases WHERE org_id=? AND source!='record'`).bind(orgId).first()) as Row;

  let signupCount = 0;
  let last: LiveSummary['last_signup'] = null;
  if (includePrivate) {
    const sc = (await env.DB.prepare(`SELECT COUNT(*) n FROM signups WHERE org_id=?`).bind(orgId).first()) as Row;
    signupCount = sc?.n ?? 0;
    const ls = (await env.DB.prepare(
      `SELECT s.*, f.household_name
       FROM signups s
       LEFT JOIN families f ON f.id=s.family_id AND f.org_id=s.org_id
       WHERE s.org_id=? AND s.source NOT IN ('csv import','spreadsheet import')
       ORDER BY s.id DESC LIMIT 1`,
    ).bind(orgId).first()) as Row | null;
    if (ls) {
      const j = JSON.parse(ls.raw_json || '{}');
      last = { id: ls.id, kid: `${j.kid_first ?? ''} ${j.kid_last ?? ''}`.trim(), guardian: `${j.guardian_first ?? ''} ${j.guardian_last ?? ''}`.trim(), status: ls.status, matched_to: ls.status === 'linked' && ls.household_name ? `${ls.household_name} family` : null, family_id: ls.family_id, kid_id: ls.kid_id, at: ls.received_at };
    }
  } else {
    const priv = await privateProgramKeys(env, orgId);
    const rows = (await env.DB.prepare(
      `SELECT s.*, f.household_name
       FROM signups s
       LEFT JOIN kids k ON k.id=s.kid_id AND k.org_id=s.org_id
       LEFT JOIN families f ON f.id=s.family_id AND f.org_id=s.org_id
       WHERE s.org_id=?
         AND (s.kid_id IS NULL OR ${notPrivateKidSql('k')})
         AND (s.family_id IS NULL OR ${notPrivateOnlyFamilySql('f')})
       ORDER BY s.id DESC`,
    ).bind(orgId).all()).results as Row[];
    for (const s of rows) {
      let j: Row = {};
      try { j = JSON.parse(s.raw_json || '{}'); } catch { j = {}; }
      const rawProgId = j.program_id != null && Number.isFinite(Number(j.program_id)) ? Number(j.program_id) : null;
      if (priv.isPrivate(rawProgId, j.program)) continue;
      signupCount++;
      if (!last && s.source !== 'csv import' && s.source !== 'spreadsheet import') {
        last = { id: s.id, kid: `${j.kid_first ?? ''} ${j.kid_last ?? ''}`.trim(), guardian: `${j.guardian_first ?? ''} ${j.guardian_last ?? ''}`.trim(), status: s.status, matched_to: s.status === 'linked' && s.household_name ? `${s.household_name} family` : null, family_id: s.family_id, kid_id: s.kid_id, at: s.received_at };
      }
    }
  }

  const attRate = Number(r.kpis[1].value.replace('%', ''));
  return { calls_open: c?.open ?? 0, urgent: c?.urgent ?? 0, watch: c?.watch ?? 0, attendance_rate: Number.isFinite(attRate) ? attRate : 0, kids_served: Number(r.kpis[0].value) || 0, hours: Number(r.kpis[3].value) || 0, sheets: r.data_quality.sheets, aliases: al?.n ?? 0, signups: signupCount, last_signup: last, updated_at: nowISO(env, org.time_zone) };
}

async function kidSnapshot(env: Env, orgId: number, kidId: number, qStart: string, qEnd: string) {
  const k = (await env.DB.prepare(`SELECT k.first_name, k.last_name, k.grade, k.school, k.site, k.program,
    (SELECT severity FROM followups f WHERE f.org_id=k.org_id AND f.kid_id=k.id AND f.status='open' ORDER BY created_at DESC LIMIT 1) sev,
    (SELECT id FROM followups f WHERE f.org_id=k.org_id AND f.kid_id=k.id AND f.status='open' ORDER BY created_at DESC LIMIT 1) fu,
    (SELECT COUNT(*) FROM attendance a JOIN sessions s ON s.id=a.session_id AND s.org_id=a.org_id WHERE a.org_id=k.org_id AND a.kid_id=k.id AND a.mark='present' AND s.status='confirmed' AND s.program=k.program AND (k.program!='mentoring' OR s.site=k.site) AND s.held_at BETWEEN ? AND ?) p,
    (SELECT COUNT(*) FROM attendance a JOIN sessions s ON s.id=a.session_id AND s.org_id=a.org_id WHERE a.org_id=k.org_id AND a.kid_id=k.id AND a.mark='absent' AND s.status='confirmed' AND s.program=k.program AND (k.program!='mentoring' OR s.site=k.site) AND s.held_at BETWEEN ? AND ?) ab
    FROM kids k WHERE k.id=? AND k.org_id=?`).bind(qStart, qEnd, qStart, qEnd, kidId, orgId).first()) as Row | null;
  if (!k) return null;
  return { name: `${k.first_name} ${k.last_name}`, sev: (k.sev || 'fine') as Severity, fu: k.fu as number | null, rate: k.p + k.ab ? Math.round((k.p / (k.p + k.ab)) * 100) : null, grade: k.grade, school: k.school };
}
const SEV_LABEL: Record<Severity, string> = { fine: 'On track', watch: 'Keep an eye', call: 'Call this week', urgent: 'Urgent' };

async function diff(env: Env, orgId: number, before: LiveSummary, kidIds: number[], kidsBefore: Map<number, Awaited<ReturnType<typeof kidSnapshot>>>, qStart: string, qEnd: string, includePrivate = false): Promise<Ripple[]> {
  const after = await liveSummary(env, orgId, includePrivate);
  const out: Ripple[] = [];
  for (const id of kidIds) {
    const b = kidsBefore.get(id), a = await kidSnapshot(env, orgId, id, qStart, qEnd);
    if (!a) continue;
    if (b && b.sev !== a.sev) out.push({ kind: (a.sev === 'call' || a.sev === 'urgent') ? 'calls' : 'kid', label: a.name, from: SEV_LABEL[b.sev], to: SEV_LABEL[a.sev], href: (a.sev === 'call' || a.sev === 'urgent') && a.fu ? `/calls/${a.fu}` : `/people/kids/${id}` });
    if (b && b.rate !== a.rate && a.rate !== null) out.push({ kind: 'people', label: `${a.name} · showed up`, from: `${b.rate ?? 'None'}%`, to: `${a.rate}%`, href: `/people/kids/${id}` });
    if (b && b.name !== a.name) out.push({ kind: 'people', label: 'Name everywhere', from: b.name, to: a.name, href: `/people/kids/${id}` });
  }
  if (before.calls_open !== after.calls_open) out.push({ kind: 'calls', label: 'Families to call', from: String(before.calls_open), to: String(after.calls_open), href: '/calls' });
  if (before.urgent !== after.urgent) out.push({ kind: 'today', label: 'Urgent', from: String(before.urgent), to: String(after.urgent), href: '/today' });
  if (before.attendance_rate !== after.attendance_rate) out.push({ kind: 'report', label: 'Report · Showed up', from: `${before.attendance_rate}%`, to: `${after.attendance_rate}%`, href: '/report?ev=attendance:all' });
  if (before.kids_served !== after.kids_served) out.push({ kind: 'report', label: 'Report · Kids served', from: String(before.kids_served), to: String(after.kids_served), href: '/report?ev=kids_served' });
  if (before.aliases !== after.aliases) out.push({ kind: 'people', label: 'Spellings learned', from: String(before.aliases), to: String(after.aliases), href: '/report' });
  return out;
}

export async function editAttendance(
  env: Env,
  orgId: number,
  attendanceId: number,
  mark: Mark,
  staffName?: string,
  includePrivate = false,
): Promise<EditResponse> {
  const t0 = Date.now();
  if (!['present', 'absent', 'unclear'].includes(mark)) throw new HttpError(400, 'mark', 'Mark must be present, absent or unclear.');
  const org = await getOrg(env, orgId);
  const q = currentQuarter(todayISO(env, org.time_zone), org.fiscal_year_start_month);
  const a = (await env.DB.prepare(`SELECT a.*, s.held_at, s.site FROM attendance a JOIN sessions s ON s.id=a.session_id AND s.org_id=a.org_id WHERE a.id=? AND a.org_id=?`).bind(attendanceId, orgId).first()) as Row | null;
  if (!a) throw new HttpError(404, 'no_line', 'That attendance line does not exist.');
  if (!includePrivate) {
    if (await isSessionPrivate(env, orgId, a.session_id)) throw new HttpError(404, 'no_line', 'That attendance line does not exist.');
    if (a.kid_id && (await isKidPrivate(env, orgId, a.kid_id))) throw new HttpError(404, 'no_line', 'That attendance line does not exist.');
  }
  const before = await liveSummary(env, orgId, includePrivate);
  const kb = new Map([[a.kid_id, a.kid_id ? await kidSnapshot(env, orgId, a.kid_id, q.start, q.end) : null]]);
  const now = nowISO(env, org.time_zone);
  const actor = staffName?.trim() || (isDemo(env) ? env.STAFF_NAME : 'Staff');
  await env.DB.prepare(`UPDATE attendance SET mark=?, match_method=CASE WHEN match_method='auto' THEN 'staff' ELSE match_method END, confirmed_at=? WHERE id=? AND org_id=?`).bind(mark, now, attendanceId, orgId).run();
  if (a.kid_id) await refreshFollowups(env, orgId, [a.kid_id], { staffName: actor });
  const k = kb.get(a.kid_id);
  await env.DB.prepare(`INSERT INTO activity (org_id, kind, text, bold, link, at) VALUES (?, 'alias', ?, ?, ?, ?)`).bind(orgId, `${actor} changed ${k?.name ?? 'a line'} on ${shortSite(env, a.site)} ${a.held_at} to ${mark === 'present' ? 'here' : mark === 'absent' ? 'missed' : 'unclear'}`, k?.name ?? 'a line', `/people/kids/${a.kid_id}`, now).run();
  return { ok: true, changes: await diff(env, orgId, before, a.kid_id ? [a.kid_id] : [], kb, q.start, q.end, includePrivate), ms: Date.now() - t0 };
}

export async function addAttendance(
  env: Env,
  orgId: number,
  sessionId: number,
  kidId: number,
  mark: Mark,
  staffName?: string,
  includePrivate = false,
): Promise<EditResponse> {
  const t0 = Date.now();
  const org = await getOrg(env, orgId);
  const q = currentQuarter(todayISO(env, org.time_zone), org.fiscal_year_start_month);
  const s = (await env.DB.prepare(`SELECT * FROM sessions WHERE id=? AND org_id=?`).bind(sessionId, orgId).first()) as Row | null;
  if (!s) throw new HttpError(404, 'no_session', 'No such session.');
  if (!includePrivate && (await isSessionPrivate(env, orgId, sessionId))) {
    throw new HttpError(404, 'no_session', 'No such session.');
  }
  const kid = (await env.DB.prepare(`SELECT id FROM kids WHERE id=? AND org_id=?`).bind(kidId, orgId).first()) as Row | null;
  if (!kid) throw new HttpError(404, 'no_kid', 'No such kid.');
  if (!includePrivate && (await isKidPrivate(env, orgId, kidId))) {
    throw new HttpError(404, 'no_kid', 'No such kid.');
  }
  const before = await liveSummary(env, orgId, includePrivate);
  const kb = new Map([[kidId, await kidSnapshot(env, orgId, kidId, q.start, q.end)]]);
  const now = nowISO(env, org.time_zone);
  const exists = await env.DB.prepare(`SELECT id FROM attendance WHERE org_id=? AND session_id=? AND kid_id=?`).bind(orgId, sessionId, kidId).first<Row>();
  if (exists) await env.DB.prepare(`UPDATE attendance SET mark=?, confirmed_at=? WHERE id=? AND org_id=?`).bind(mark, now, exists.id, orgId).run();
  else {
    const n = (await env.DB.prepare(`SELECT COUNT(*) n FROM attendance WHERE org_id=? AND session_id=?`).bind(orgId, sessionId).first()) as Row;
    const k = kb.get(kidId);
    await env.DB.prepare(`INSERT INTO attendance (org_id, session_id, kid_id, raw_text, mark, row_index, match_probability, match_method, confirmed_at) VALUES (?,?,?,?,?,?,1,'staff',?)`).bind(orgId, sessionId, kidId, k?.name ?? '', mark, (n?.n ?? 0) + 1, now).run();
  }
  await refreshFollowups(env, orgId, [kidId], { staffName });
  return { ok: true, changes: await diff(env, orgId, before, [kidId], kb, q.start, q.end, includePrivate), ms: Date.now() - t0 };
}

export async function editKid(
  env: Env,
  orgId: number,
  kidId: number,
  body: Record<string, unknown>,
  staffName?: string,
  opts: { isOwner: boolean; includePrivate: boolean } = { isOwner: true, includePrivate: false },
): Promise<EditResponse> {
  const t0 = Date.now();
  const k = (await env.DB.prepare(`SELECT * FROM kids WHERE id=? AND org_id=?`).bind(kidId, orgId).first()) as Row | null;
  if (!k) throw new HttpError(404, 'no_kid', 'No such kid.');
  // R2-2: A kid in a private program is 404 for anyone who may not see private programs.
  if (!opts.includePrivate && (await isProgramPrivate(env, orgId, k.program_id, k.program))) {
    throw new HttpError(404, 'no_kid', 'No such kid.');
  }

  // R2-2: Changing program_id or program text is strictly owner-only.
  const wantsProgramChange = body.program_id !== undefined || body.program !== undefined;
  if (wantsProgramChange && !opts.isOwner) {
    throw new HttpError(403, 'owner_only', 'Only organization owners can change a child\'s program.');
  }

  const allowed = ['first_name', 'last_name', 'preferred_name', 'grade', 'school', 'program', 'site', 'status'];
  const sets: [string, unknown][] = Object.entries(body)
    .filter(([key, v]) => allowed.includes(key) && typeof v === 'string')
    .map(([key, v]) => [key, String(v).trim()]);

  if (body.program_id !== undefined && body.program_id !== null) {
    const p = await env.DB.prepare(`SELECT id, name FROM programs WHERE id = ? AND org_id = ?`).bind(Number(body.program_id), orgId).first<{ id: number; name: string }>();
    if (!p) throw new HttpError(404, 'no_program', 'No such program.');
    if (!opts.includePrivate && (await isProgramPrivate(env, orgId, p.id, p.name))) {
      throw new HttpError(403, 'owner_only', 'Only organization owners can assign a child to a private program.');
    }
    sets.push(['program_id', p.id]);
    if (!sets.some(([c]) => c === 'program')) sets.push(['program', p.name]);
  } else if (typeof body.program === 'string' && !opts.includePrivate && (await isProgramPrivate(env, orgId, null, body.program))) {
    throw new HttpError(403, 'owner_only', 'Only organization owners can assign a child to a private program.');
  }
  if (body.site_id !== undefined && body.site_id !== null) {
    const st = await env.DB.prepare(`SELECT id, name FROM sites WHERE id = ? AND org_id = ?`).bind(Number(body.site_id), orgId).first<{ id: number; name: string }>();
    if (!st) throw new HttpError(404, 'no_site', 'No such site.');
    sets.push(['site_id', st.id]);
    if (!sets.some(([c]) => c === 'site')) sets.push(['site', st.name]);
  }

  if (!sets.length) throw new HttpError(400, 'fields', 'Nothing to change.');
  const org = await getOrg(env, orgId);
  const today = todayISO(env, org.time_zone);
  const q = currentQuarter(today, org.fiscal_year_start_month);
  const before = await liveSummary(env, orgId, opts.includePrivate);
  const kb = new Map([[kidId, await kidSnapshot(env, orgId, kidId, q.start, q.end)]]);
  const actor = staffName?.trim() || (isDemo(env) ? env.STAFF_NAME : 'Staff');
  const now = nowISO(env, org.time_zone);
  await env.DB.prepare(`UPDATE kids SET ${sets.map(([c]) => `${c}=?`).join(', ')} WHERE id=? AND org_id=?`).bind(...sets.map(([, v]) => v), kidId, orgId).run();
  const nk = (await env.DB.prepare(`SELECT * FROM kids WHERE id=? AND org_id=?`).bind(kidId, orgId).first()) as Row;
  if (nk.school !== k.school) {
    await env.DB.prepare(`INSERT INTO kid_status_history (org_id, kid_id, from_status, to_status, from_school, to_school, changed_at, note) VALUES (?,?,?,?,?,?,?,?)`)
      .bind(orgId, kidId, k.status, nk.status === 'active' ? 'changed_school' : nk.status, k.school, nk.school, today, `Changed by ${actor}`).run();
    if (nk.status === 'active') await env.DB.prepare(`UPDATE kids SET status='changed_school' WHERE id=? AND org_id=?`).bind(kidId, orgId).run();
  } else if (nk.status !== k.status) {
    await env.DB.prepare(`INSERT INTO kid_status_history (org_id, kid_id, from_status, to_status, from_school, to_school, changed_at, note) VALUES (?,?,?,?,?,?,?,?)`)
      .bind(orgId, kidId, k.status, nk.status, k.school, nk.school, today, `Status changed by ${actor}`).run();
  }
  const name = `${nk.first_name} ${nk.last_name}`;
  await env.DB.prepare(`INSERT OR IGNORE INTO aliases (org_id, entity, entity_id, raw_text, normalized, source, probability, first_seen_at) VALUES (?, 'kid',?,?,?,'record',1,?)`).bind(orgId, kidId, name, normalize(name), now).run();
  await refreshFollowups(env, orgId, [kidId], { staffName: actor });
  const changes = await diff(env, orgId, before, [kidId], kb, q.start, q.end, opts.includePrivate);
  if (nk.school !== k.school) changes.unshift({ kind: 'report', label: 'School history kept · counted once', from: k.school, to: nk.school, href: `/people/kids/${kidId}` });
  return { ok: true, changes, ms: Date.now() - t0 };
}

export async function editFamily(
  env: Env,
  orgId: number,
  familyId: number,
  body: Record<string, unknown>,
  staffName?: string,
  includePrivate = false,
): Promise<EditResponse> {
  const t0 = Date.now();
  const allowed = ['primary_contact_name', 'relationship', 'phone', 'language', 'neighborhood', 'household_name', 'email'];
  const sets = Object.entries(body).filter(([k, v]) => allowed.includes(k) && typeof v === 'string');
  if (!sets.length) throw new HttpError(400, 'fields', 'Nothing to change.');
  const org = await getOrg(env, orgId);
  const q = currentQuarter(todayISO(env, org.time_zone), org.fiscal_year_start_month);
  const f = (await env.DB.prepare(`SELECT * FROM families WHERE id=? AND org_id=?`).bind(familyId, orgId).first()) as Row | null;
  if (!f) throw new HttpError(404, 'no_family', 'No such family.');
  if (!includePrivate && (await isFamilyPrivateOnly(env, orgId, familyId))) {
    throw new HttpError(404, 'no_family', 'No such family.');
  }
  if (body.language && !['en', 'es', 'ht'].includes(String(body.language))) throw new HttpError(400, 'language', 'Language must be en, es or ht.');
  const before = await liveSummary(env, orgId, includePrivate);
  const privKidClause = includePrivate ? '' : ` AND ${notPrivateKidSql('k')}`;
  const kids = ((await env.DB.prepare(`SELECT k.id FROM kids k WHERE k.org_id=? AND k.family_id=?${privKidClause}`).bind(orgId, familyId).all()).results as Row[]).map((r) => r.id);
  const kb = new Map<number, Awaited<ReturnType<typeof kidSnapshot>>>();
  for (const id of kids) kb.set(id, await kidSnapshot(env, orgId, id, q.start, q.end));
  const now = nowISO(env, org.time_zone);
  await env.DB.prepare(`UPDATE families SET ${sets.map(([c]) => `${c}=?`).join(', ')} WHERE id=? AND org_id=?`).bind(...sets.map(([, v]) => String(v).trim()), familyId, orgId).run();
  const changes: Ripple[] = [];
  if (body.primary_contact_name && String(body.primary_contact_name) !== f.primary_contact_name) {
    await env.DB.prepare(`INSERT OR IGNORE INTO aliases (org_id, entity, entity_id, raw_text, normalized, source, probability, first_seen_at) VALUES (?, 'family',?,?,?,'record',1,?)`).bind(orgId, familyId, String(body.primary_contact_name), normalize(String(body.primary_contact_name)), now).run();
    changes.push({ kind: 'family', label: 'Guardian name everywhere', from: f.primary_contact_name, to: String(body.primary_contact_name).trim(), href: `/people/families/${familyId}` });
  }
  if (body.language && body.language !== f.language) {
    // open drafts must be rewritten in the new language
    await env.DB.prepare(`UPDATE followups SET language=?, draft_text=NULL, draft_translation=NULL, updated_at=? WHERE org_id=? AND family_id=? AND status='open'`).bind(body.language, now, orgId, familyId).run();
    await refreshFollowups(env, orgId, kids, { staffName });
    changes.push({ kind: 'calls', label: 'Message language', from: LANG_NAME[f.language], to: LANG_NAME[body.language as Lang], href: '/calls' });
  }
  if (body.phone && body.phone !== f.phone) changes.push({ kind: 'calls', label: 'Phone on every call', from: f.phone, to: String(body.phone).trim(), href: '/calls' });
  return { ok: true, changes: [...changes, ...(await diff(env, orgId, before, kids, kb, q.start, q.end, includePrivate))], ms: Date.now() - t0 };
}
