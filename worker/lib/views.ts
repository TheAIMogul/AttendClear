// Read models for every screen, computed live from D1, scoped by org_id, using org time zone and dynamic periods.
import type {
  BBox, Breakdown, ChannelMessage, EvidenceResponse, FamilyDetail, FamilyListItem, Fact, FollowupItem, KidDetail, KidListItem, Lang, Mark,
  MentorDetail, MentorListItem, ReportResponse, SearchResult, Severity, SignupItem, StripDot, WeekResponse, WeekSession,
} from '../../shared/types';
import { SAMPLES } from '../seed/samples';
import { fmtNext, nextSession, SEV_RANK } from './followups';
import { getOrg } from './org';
import { availableQuarters, currentQuarter, resolveReportPeriod, type ReportPeriod } from './periods';
import { isFamilyPrivateOnly, isFollowupPrivate, isKidPrivate, isSessionPrivate, notPrivateHoursSql, notPrivateKidSql, notPrivateOnlyFamilySql, notPrivateSessionSql, privateProgramKeys } from './privacy';
import { type Env, addDays, daysBetween, dow, initials, isDemo, localHour, md, normalize, programLabel, shortSite, time12, todayISO, weekRange, LANG_NAME } from './util';

type Row = Record<string, any>;
const all = async (env: Env, sql: string, ...b: unknown[]) => ((await env.DB.prepare(sql).bind(...b).all()).results as Row[]);
const one = async (env: Env, sql: string, ...b: unknown[]) => (await env.DB.prepare(sql).bind(...b).first()) as Row | null;
const pct = (p: number, a: number) => (p + a ? Math.round((p / (p + a)) * 1000) / 10 : null);
const parseBox = (s: string | null): BBox | null => { try { return s ? (JSON.parse(s) as BBox) : null; } catch { return null; } };
const MON_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export type PeriodQuery = { quarter?: string | null; start?: string | null; end?: string | null };

/* ---------------- shared: strips & follow-ups ---------------- */
async function stripsFor(env: Env, orgId: number, kidIds: number[], period: { start: string; end: string }): Promise<Map<number, StripDot[]>> {
  const out = new Map<number, StripDot[]>();
  if (!kidIds.length) return out;
  const ph = kidIds.map(() => '?').join(',');
  const rows = await all(env, `SELECT a.id, a.kid_id, a.session_id, a.mark, s.held_at, s.program, s.site, k.program AS kp, k.site AS ks
    FROM attendance a
    JOIN sessions s ON s.id=a.session_id AND s.org_id=a.org_id
    JOIN kids k ON k.id=a.kid_id AND k.org_id=a.org_id
    WHERE a.org_id=? AND a.kid_id IN (${ph}) AND s.held_at BETWEEN ? AND ? AND s.status='confirmed' ORDER BY s.held_at`, orgId, ...kidIds, period.start, period.end);
  const flags = await all(env, `SELECT kid_id, reason_json FROM followups WHERE org_id=? AND kid_id IN (${ph}) AND status='open' AND severity IN ('call','urgent')`, orgId, ...kidIds);
  const flagged = new Map<number, Set<string>>();
  for (const f of flags) flagged.set(f.kid_id, new Set(JSON.parse(f.reason_json || '{}').missed || []));
  for (const r of rows) {
    if (r.program !== r.kp && r.kp !== 'workshop') continue; // primary program only (workshop kids show workshops)
    if (r.kp === 'mentoring' && r.site !== r.ks) continue;
    const list = out.get(r.kid_id) || [];
    list.push({ attendance_id: r.id, session_id: r.session_id, held_at: r.held_at, mark: r.mark, flagged: !!flagged.get(r.kid_id)?.has(r.held_at) });
    out.set(r.kid_id, list);
  }
  return out;
}

async function messagesFor(env: Env, orgId: number, followupIds: number[]): Promise<Map<number, ChannelMessage[]>> {
  const out = new Map<number, ChannelMessage[]>();
  if (!followupIds.length) return out;
  const ph = followupIds.map(() => '?').join(',');
  const msgs = await all(env, `SELECT * FROM messages WHERE org_id=? AND followup_id IN (${ph}) ORDER BY created_at, id`, orgId, ...followupIds);
  const ev = msgs.length ? await all(env, `SELECT * FROM message_events WHERE org_id=? AND message_id IN (${msgs.map(() => '?').join(',')}) ORDER BY at, id`, orgId, ...msgs.map((m) => m.id)) : [];
  for (const m of msgs) {
    const list = out.get(m.followup_id) || [];
    list.push({
      id: m.id,
      direction: m.direction,
      channel: m.channel,
      body: m.body,
      to_email: m.to_email ?? null,
      subject: m.subject ?? null,
      error_code: m.error_code ?? null,
      error_message: m.error_message ?? null,
      provider: m.provider,
      provider_message_id: m.provider_message_id,
      status: m.status,
      created_at: m.created_at,
      events: ev.filter((e) => e.message_id === m.id).map((e) => ({ status: e.status, at: e.at })),
    });
    out.set(m.followup_id, list);
  }
  return out;
}

function headline(r: Row, consecutive: number, misses30: number, program: string, contacted: boolean): string {
  const day = r.weekday ? `${r.weekday}s` : unitName(program);
  const who = contacted ? 'The family has been contacted.' : 'Nobody has called yet.';
  if (consecutive >= 2) return `Missed ${consecutive} ${day} in a row. ${who}`;
  if (misses30 >= 2) return `Missed ${misses30} of the last ${Math.min(4, misses30 + 1)} sessions. ${who}`;
  return `Missed the last session. ${who}`;
}
const unitName = (p: string) => (p === 'workshop' ? 'workshops' : 'sessions');

export async function followupItems(
  env: Env,
  orgId: number,
  where: string,
  binds: unknown[] = [],
  includePrivate = false,
): Promise<FollowupItem[]> {
  const org = await getOrg(env, orgId);
  const today = todayISO(env, org.time_zone);
  const q = currentQuarter(today, org.fiscal_year_start_month);
  const privKidClause = includePrivate ? '' : ` AND ${notPrivateKidSql('k')}`;
  const rows = await all(env, `SELECT fu.*, k.first_name, k.last_name, k.preferred_name, k.grade, k.school, k.program, k.site,
      f.household_name, f.primary_contact_name AS guardian, f.relationship, f.phone,
      f.email AS guardian_email, f.email_unsubscribed_at, f.email_consent_at,
      (SELECT m.full_name FROM matches x JOIN mentors m ON m.id=x.mentor_id AND m.org_id=x.org_id WHERE x.org_id=k.org_id AND x.kid_id=k.id AND x.ended_at IS NULL ORDER BY x.started_at DESC LIMIT 1) AS mentor,
      (SELECT x.started_at FROM matches x WHERE x.org_id=k.org_id AND x.kid_id=k.id AND x.ended_at IS NULL ORDER BY x.started_at DESC LIMIT 1) AS mentor_since,
      (SELECT MAX(happened_at) FROM contacts c WHERE c.org_id=k.org_id AND c.kid_id=k.id) AS last_contact
    FROM followups fu
    JOIN kids k ON k.id=fu.kid_id AND k.org_id=fu.org_id
    JOIN families f ON f.id=fu.family_id AND f.org_id=fu.org_id
    WHERE fu.org_id=?${privKidClause} AND (${where})`, orgId, ...binds);
  if (!rows.length) return [];
  const strips = await stripsFor(env, orgId, rows.map((r) => r.kid_id), q);
  const msgs = await messagesFor(env, orgId, rows.map((r) => r.id));
  const items: FollowupItem[] = [];
  for (const r of rows) {
    const reason = JSON.parse(r.reason_json || '{}');
    const strip = strips.get(r.kid_id) || [];
    const recent = strip.slice(-4).map((d) => ({ date: d.held_at, mark: d.mark }));
    let consecutive = 0;
    for (let i = strip.length - 1; i >= 0; i--) { if (strip[i].mark === 'absent') consecutive++; else if (strip[i].mark === 'present') break; }
    const misses30 = strip.filter((d) => d.mark === 'absent' && daysBetween(d.held_at, today) <= 30).length;
    const lastPresent = [...strip].reverse().find((d) => d.mark === 'present')?.held_at ?? null;
    const factsRaw = JSON.parse(r.facts_json || '[]');
    const facts: Fact[] = Array.isArray(factsRaw) ? factsRaw : factsRaw.facts || [];
    const highlights: string[] = Array.isArray(factsRaw) ? [] : factsRaw.highlights || [];
    const kidName = `${r.first_name} ${r.last_name}`;
    const weekday = strip.length ? ({ 0: 'Sunday', 1: 'Monday', 2: 'Tuesday', 3: 'Wednesday', 4: 'Thursday', 5: 'Friday', 6: 'Saturday' } as Record<number, string>)[new Date(strip[strip.length - 1].held_at + 'T12:00:00Z').getUTCDay()] : null;
    const contacted = !!r.sent_at || (!!r.last_contact && daysBetween(String(r.last_contact), today) <= 14 && String(r.last_contact) >= String(r.created_at).slice(0, 10));
    const reasonBits = [
      consecutive >= 2 ? `${consecutive} missed in a row` : misses30 >= 2 ? `${misses30} of the last ${Math.min(strip.length, 4)} missed` : 'missed the last session',
      lastPresent ? `last here ${md(lastPresent)}` : null,
    ].filter(Boolean);
    const msgList = msgs.get(r.id) || [];
    const draftHighlights = highlights.length ? highlights : [r.first_name, r.mentor?.split(' ')[0], ...(reason.missed || []).map(md), shortSite(env, r.site)].filter((h: string | undefined) => !!h && r.draft_text?.includes(h));
    const next = reason.next ?? fmtNext(await nextSession(env, orgId, r.program, r.site, today));
    items.push({
      id: r.id, kid_id: r.kid_id, kid_name: kidName, kid_initials: initials(kidName), kid_grade: r.grade, kid_school: r.school,
      family_id: r.family_id, household_name: r.household_name, guardian_name: r.guardian, guardian_relationship: r.relationship || 'Mom', guardian_phone: r.phone || '',
      guardian_email: r.guardian_email || null, email_unsubscribed: !!r.email_unsubscribed_at, email_consent_at: r.email_consent_at || null,
      language: (r.language || 'en') as Lang, severity: r.severity, severity_score: r.severity_score ?? 0, severity_confidence: r.severity_confidence ?? 0, needs_staff_review: !!r.needs_review,
      reason: reasonBits.join(' · '), headline: headline({ weekday }, consecutive, misses30, r.program, contacted),
      consecutive_misses: consecutive, misses_30d: misses30, last_present: lastPresent,
      mentor_name: r.mentor, mentor_since: r.mentor_since, program: r.program, site: r.site,
      recent, strip, draft_text: r.draft_text || '', draft_translation: r.draft_translation, draft_highlights: draftHighlights, facts,
      status: r.status, created_at: r.created_at, sent_at: r.sent_at, replied_at: r.replied_at, next_session: next,
      messages: msgList,
      reminder_at: r.sent_at && r.status === 'sent' ? addDays(String(r.sent_at), 3) : null,
    });
  }
  items.sort((a, b) => SEV_RANK[b.severity] - SEV_RANK[a.severity] || b.consecutive_misses - a.consecutive_misses || (a.last_present || '').localeCompare(b.last_present || ''));
  return items;
}

/* ---------------- period stats used by Today and Report ---------------- */
async function quarterStats(env: Env, orgId: number, period: ReportPeriod) {
  const rateRows = await all(env, `SELECT s.held_at, s.program, s.site, SUM(a.mark='present') p, SUM(a.mark='absent') ab, SUM(a.mark='unclear') u
    FROM attendance a JOIN sessions s ON s.id=a.session_id AND s.org_id=a.org_id
    WHERE a.org_id=? AND s.held_at BETWEEN ? AND ? AND s.status='confirmed' AND a.kid_id IS NOT NULL GROUP BY s.id`, orgId, period.start, period.end);
  const weeks = new Map<string, { p: number; a: number }>();
  for (const r of rateRows) { const w = weekRange(r.held_at).start; const x = weeks.get(w) || { p: 0, a: 0 }; x.p += r.p; x.a += r.ab; weeks.set(w, x); }
  const weekly = [...weeks.entries()].sort().map(([w, x]) => ({ week: w, rate: pct(x.p, x.a) ?? 0 }));
  const P = rateRows.reduce((s, r) => s + r.p, 0), A = rateRows.reduce((s, r) => s + r.ab, 0), U = rateRows.reduce((s, r) => s + r.u, 0);
  return { rateRows, weekly, quarterRate: pct(P, A) ?? 0, P, A, U };
}

async function followupStats(env: Env, orgId: number, period: ReportPeriod) {
  const fus = await all(env, `SELECT fu.id, fu.kid_id, fu.first_miss_at, fu.created_at, fu.status, fu.sent_at, fu.replied_at,
      (SELECT MIN(happened_at) FROM contacts c WHERE c.org_id=fu.org_id AND c.followup_id=fu.id) AS contact_at
    FROM followups fu WHERE fu.org_id=? AND fu.severity IN ('call','urgent') AND fu.created_at BETWEEN ? AND ?`, orgId, period.start, period.end + 'T23:59:59');
  const reached = fus.filter((f) => f.contact_at || f.replied_at || f.status === 'replied' || f.status === 'closed');
  const days = reached.map((f) => daysBetween(f.first_miss_at || f.created_at, (f.contact_at || f.replied_at || f.sent_at || f.created_at))).filter((d) => d >= 0).sort((a, b) => a - b);
  const median = days.length ? days[Math.floor(days.length / 2)] : null;
  // came back within 2 weeks of contact
  let back = 0;
  for (const f of reached) {
    const after = await one(env, `SELECT 1 FROM attendance a JOIN sessions s ON s.id=a.session_id AND s.org_id=a.org_id WHERE a.org_id=? AND a.kid_id=? AND a.mark='present' AND s.held_at > ? AND s.held_at <= ? LIMIT 1`, orgId, f.kid_id, String(f.contact_at || f.replied_at || f.created_at).slice(0, 10), addDays(String(f.contact_at || f.replied_at || f.created_at), 14));
    if (after) back++;
  }
  return { flagged: fus.length, reached: reached.length, back, median };
}

async function hoursStats(env: Env, orgId: number, period: ReportPeriod) {
  const rows = await all(env, `SELECT h.mentor_id, m.full_name, SUM(CASE WHEN h.superseded_by IS NULL THEN h.hours ELSE 0 END) hrs, SUM(h.superseded_by IS NOT NULL) dupes, COUNT(*) n
    FROM hours h JOIN mentors m ON m.id=h.mentor_id AND m.org_id=h.org_id WHERE h.org_id=? AND h.held_on BETWEEN ? AND ? GROUP BY h.mentor_id ORDER BY hrs DESC`, orgId, period.start, period.end);
  return { total: Math.round(rows.reduce((s, r) => s + r.hrs, 0) * 10) / 10, dupes: rows.reduce((s, r) => s + r.dupes, 0), entries: rows.reduce((s, r) => s + r.n, 0), mentors: rows.filter((r) => r.hrs > 0).length, rows };
}

/* ---------------- Today ---------------- */
export async function week(env: Env, orgId: number, staffName?: string, includePrivate = false): Promise<WeekResponse> {
  const org = await getOrg(env, orgId);
  const today = todayISO(env, org.time_zone);
  const q = currentQuarter(today, org.fiscal_year_start_month);
  const range = weekRange(today);
  const privSessClause = includePrivate ? '' : ` AND ${notPrivateSessionSql('s')}`;
  const privKidClause = includePrivate ? '' : ` AND ${notPrivateKidSql('k')}`;
  const sessions = await all(
    env,
    `SELECT s.*, (SELECT COUNT(*) FROM attendance a WHERE a.org_id=s.org_id AND a.session_id=s.id AND a.kid_id IS NOT NULL) kids
     FROM sessions s
     WHERE s.org_id=?${privSessClause} AND s.held_at BETWEEN ? AND ? AND s.status='confirmed'
     ORDER BY s.held_at, s.start_time`,
    orgId,
    range.start,
    range.end,
  );
  const expected: { date: string; program: string; site: string; time: string }[] = isDemo(env)
    ? [
        { date: range.start, program: 'counseling', site: 'Tidepath office', time: '15:00' },
        { date: addDays(range.start, 2), program: 'mentoring', site: 'Citrus Grove MS', time: '16:00' },
        { date: addDays(range.start, 3), program: 'mentoring', site: 'West Little River CC', time: '16:30' },
      ]
    : [];
  const days: WeekResponse['days'] = [];
  let sheetsIn = 0, sheetsExpected = 0;
  let snapPending: { label: string; detail: string; sample_key: string | null } | null = null;
  const sat = addDays(range.start, 5);
  const sun = addDays(range.start, 6);
  const includeWeekend = !isDemo(env) && (today === sat || today === sun || sessions.some((s) => s.held_at === sat || s.held_at === sun));
  const dayCount = includeWeekend ? 7 : 5;
  for (let i = 0; i < dayCount; i++) {
    const date = addDays(range.start, i);
    const list: WeekSession[] = [];
    for (const s of sessions.filter((x) => x.held_at === date)) {
      list.push({ program: s.program, site: shortSite(env, s.site), time: time12(s.start_time), status: 'captured', kids: s.kids, session_id: s.id, sample_key: null });
    }
    for (const e of expected.filter((x) => x.date === date)) {
      if (sessions.some((s) => s.held_at === date && s.program === e.program && s.site === e.site)) continue;
      const sample = SAMPLES.find((x) => x.held_at === date && x.site === e.site && x.program === e.program && !x.session_id);
      const status = date <= today ? 'waiting' : 'upcoming';
      list.push({ program: e.program as WeekSession['program'], site: shortSite(env, e.site), time: time12(e.time), status, kids: null, session_id: null, sample_key: sample?.key ?? null });
      if (status === 'waiting' && !snapPending) snapPending = { label: date === today ? "Snap today's sheet" : `Snap ${dow(date)}'s sheet`, detail: `${shortSite(env, e.site)} ${e.program} · ${time12(e.time)}`, sample_key: sample?.key ?? null };
    }
    for (const s of list) { if (s.status !== 'upcoming') sheetsExpected++; if (s.status === 'captured') sheetsIn++; }
    days.push({ date, dow: date === today ? 'Today' : dow(date), day: Number(date.slice(8)), is_today: date === today, sessions: list });
  }
  const open = await followupItems(env, orgId, `fu.status='open' AND fu.severity IN ('call','urgent','watch')`, [], includePrivate);
  const call = open.filter((f) => SEV_RANK[f.severity] >= 2);
  const watch = open.filter((f) => f.severity === 'watch');
  const doneThisWeek = (await one(
    env,
    `SELECT COUNT(*) n FROM followups fu JOIN kids k ON k.id=fu.kid_id AND k.org_id=fu.org_id
     WHERE fu.org_id=?${privKidClause} AND fu.severity IN ('call','urgent') AND (fu.sent_at >= ? OR fu.closed_at >= ?) AND fu.status IN ('sent','replied','closed')`,
    orgId,
    range.start,
    range.start,
  ))?.n ?? 0;
  const { weekly, quarterRate } = await quarterStats(env, orgId, q);
  const thisWeek = weekly.find((w) => w.week === range.start)?.rate ?? null;
  const prevWeek = weekly.filter((w) => w.week < range.start).slice(-1)[0]?.rate ?? null;
  const fs = await followupStats(env, orgId, q);
  const hs = await hoursStats(env, orgId, q);
  const rawFeed = await all(env, `SELECT * FROM activity WHERE org_id=? ORDER BY at DESC, id DESC LIMIT 20`, orgId);
  const feed: WeekResponse['feed'] = [];
  for (const a of rawFeed) {
    if (feed.length >= 4) break;
    if (!includePrivate && a.link) {
      const link = String(a.link);
      const kidMatch = link.match(/^\/people\/kids\/(\d+)/);
      if (kidMatch && (await isKidPrivate(env, orgId, Number(kidMatch[1])))) continue;
      const famMatch = link.match(/^\/people\/families\/(\d+)/);
      if (famMatch && (await isFamilyPrivateOnly(env, orgId, Number(famMatch[1])))) continue;
      const callMatch = link.match(/^\/calls\/(\d+)/);
      if (callMatch && (await isFollowupPrivate(env, orgId, Number(callMatch[1])))) continue;
      const sessMatch = link.match(/^(?:\/snap\/(\d+)|\/report\?ev=session:(\d+))/);
      const sessId = sessMatch ? Number(sessMatch[1] || sessMatch[2]) : null;
      if (sessId && (await isSessionPrivate(env, orgId, sessId))) continue;
    }
    feed.push({ kind: a.kind, text: a.text, bold: a.bold || '', when: a.at.slice(0, 10) === today ? 'Today' : a.at.slice(0, 10) >= range.start ? dow(a.at) : md(a.at), link: a.link });
  }
  const sheetsCaptured = (await one(env, `SELECT COUNT(*) n FROM sessions s WHERE s.org_id=?${privSessClause} AND s.status='confirmed' AND s.held_at BETWEEN ? AND ?`, orgId, q.start, q.end))?.n ?? 0;
  const linkedSignups = (await one(env, `SELECT COUNT(*) n FROM signups s LEFT JOIN kids k ON k.id=s.kid_id AND k.org_id=s.org_id WHERE s.org_id=? AND s.status='linked' AND s.received_at >= ?${includePrivate ? '' : ` AND (s.kid_id IS NULL OR ${notPrivateKidSql('k')})`}`, orgId, q.start))?.n ?? 0;
  const review = (await one(env, `SELECT COUNT(*) n FROM signups s LEFT JOIN kids k ON k.id=s.kid_id AND k.org_id=s.org_id WHERE s.org_id=? AND s.status='review'${includePrivate ? '' : ` AND (s.kid_id IS NULL OR ${notPrivateKidSql('k')})`}`, orgId))?.n ?? 0;
  const schoolChange = await one(env, `SELECT h.*, k.first_name FROM kid_status_history h JOIN kids k ON k.id=h.kid_id AND k.org_id=h.org_id WHERE h.org_id=?${privKidClause} AND COALESCE(h.from_school,'') != COALESCE(h.to_school,'') AND COALESCE(h.to_school,'') != '' ORDER BY h.changed_at DESC LIMIT 1`, orgId);
  const unmatched = await one(env, `SELECT a.raw_text, s.held_at, s.id sid FROM attendance a JOIN sessions s ON s.id=a.session_id AND s.org_id=a.org_id WHERE a.org_id=?${privSessClause} AND a.kid_id IS NULL AND a.match_method='skipped' ORDER BY s.held_at DESC LIMIT 1`, orgId);
  const unmatchedN = (await one(env, `SELECT COUNT(*) n FROM attendance a JOIN sessions s ON s.id=a.session_id AND s.org_id=a.org_id WHERE a.org_id=?${privSessClause} AND a.kid_id IS NULL AND a.match_method='skipped'`, orgId))?.n ?? 0;
  const checks: WeekResponse['checks'] = [];
  if (review) checks.push({ kind: 'signups', title: `${review} new sign-up${review > 1 ? 's' : ''}`, detail: 'Might be kids we already know', link: '/people?tab=signups' });
  if (schoolChange) checks.push({ kind: 'school_change', title: `${schoolChange.first_name} changed schools`, detail: `${schoolChange.to_school} since ${md(schoolChange.changed_at)}`, link: `/people/kids/${schoolChange.kid_id}` });
  if (unmatched) checks.push({ kind: 'unmatched', title: `${unmatchedN} name${unmatchedN > 1 ? 's' : ''} nobody matched`, detail: `"${unmatched.raw_text}" on the ${md(unmatched.held_at)} sheet`, link: `/report?ev=data_quality:unresolved` });
  const greetingHour = localHour(org.time_zone);
  const greetBase = `Good ${greetingHour < 12 ? 'morning' : greetingHour < 18 ? 'afternoon' : 'evening'}`;
  const greetWho = staffName?.trim() || (isDemo(env) ? env.STAFF_NAME : '');
  return {
    today, now: new Date().toISOString(),
    greeting: greetWho ? `${greetBase}, ${greetWho}` : greetBase,
    range,
    headline: { count: call.length, text: call.length ? `${call.length} ${call.length === 1 ? 'family needs' : 'families need'} a call.` : "Everybody's accounted for this week.", sub: call.length ? 'Everything else is on track.' : `${md(range.start)} to ${md(range.end)}` },
    plan: {
      snap: snapPending ? { done: false, ...snapPending } : { done: true, label: sheetsIn > 0 ? 'Sheets are in' : 'Ready to snap a sheet', detail: sheetsExpected > 0 ? `${sheetsIn} of ${sheetsExpected} captured this week` : 'Snap a photo of any sign-in sheet to record attendance', sample_key: null },
      calls: { done: doneThisWeek, total: doneThisWeek + call.length },
      report: { ready: true, due: md(addDays(q.end, 15)) },
    },
    days, sheets_in: sheetsIn, sheets_expected: sheetsExpected, call, watch,
    stats: {
      attendance_rate_quarter: quarterRate, attendance_rate_week: thisWeek, delta_pts: thisWeek !== null && prevWeek !== null ? Math.round((thisWeek - prevWeek) * 10) / 10 : 0,
      weekly_rates: weekly.slice(-11), reached: fs.reached, flagged: fs.flagged, median_days_to_contact: fs.median,
      hours_quarter: hs.total, hours_dupes_removed: hs.dupes, mentors: hs.mentors,
      top_mentor: hs.rows[0] ? { name: hs.rows[0].full_name, hours: hs.rows[0].hrs } : null, mentor_initials: hs.rows.slice(0, 4).map((r) => initials(r.full_name)),
    },
    feed,
    typing_hours_saved: Math.round(((sheetsCaptured * 40) + linkedSignups * 3) / 60),
    checks,
  };
}

/* ---------------- People ---------------- */
export async function kidList(
  env: Env,
  orgId: number,
  q: { q?: string; program?: string; site?: string; flag?: string },
  includePrivate = false,
): Promise<KidListItem[]> {
  const org = await getOrg(env, orgId);
  const period = currentQuarter(todayISO(env, org.time_zone), org.fiscal_year_start_month);
  const privKidClause = includePrivate ? '' : ` AND ${notPrivateKidSql('k')}`;
  let rows = await all(env, `SELECT k.*, f.household_name, f.language,
      (SELECT m.full_name FROM matches x JOIN mentors m ON m.id=x.mentor_id AND m.org_id=x.org_id WHERE x.org_id=k.org_id AND x.kid_id=k.id AND x.ended_at IS NULL LIMIT 1) mentor,
      (SELECT severity FROM followups fu WHERE fu.org_id=k.org_id AND fu.kid_id=k.id AND fu.status='open' ORDER BY created_at DESC LIMIT 1) severity
    FROM kids k JOIN families f ON f.id=k.family_id AND f.org_id=k.org_id
    WHERE k.org_id=?${privKidClause} ORDER BY k.last_name, k.first_name`, orgId);
  const matchedAlias = new Map<number, string>();
  if (q.q) {
    const n = normalize(q.q);
    const nn = n.replace(/ /g, '');
    const al = await all(env, `SELECT entity, entity_id, raw_text, normalized FROM aliases WHERE org_id=? AND entity IN ('kid','family')`, orgId);
    const famKids = new Map<number, number[]>();
    for (const r of rows) famKids.set(r.family_id, [...(famKids.get(r.family_id) || []), r.id]);
    const hit = new Set<number>();
    for (const a of al) {
      if (a.normalized.includes(n) || a.normalized.replace(/ /g, '').includes(nn)) {
        const ids = a.entity === 'kid' ? [a.entity_id] : famKids.get(a.entity_id) || [];
        for (const id of ids) { hit.add(id); if (normalize(a.raw_text) !== normalize(`${rows.find((r) => r.id === id)?.first_name} ${rows.find((r) => r.id === id)?.last_name}`)) matchedAlias.set(id, a.raw_text); }
      }
    }
    rows = rows.filter((r) => hit.has(r.id) || normalize(`${r.first_name} ${r.last_name} ${r.household_name} ${r.school}`).includes(n));
  }
  if (q.program) rows = rows.filter((r) => normalize(r.program) === normalize(q.program!));
  if (q.site) rows = rows.filter((r) => normalize(r.site).includes(normalize(q.site!)));
  if (q.flag === 'call') rows = rows.filter((r) => r.severity === 'call' || r.severity === 'urgent');
  const strips = await stripsFor(env, orgId, rows.map((r) => r.id), period);
  return rows.map((r) => {
    const s = strips.get(r.id) || [];
    const p = s.filter((d) => d.mark === 'present').length, a = s.filter((d) => d.mark === 'absent').length;
    const name = `${r.first_name} ${r.last_name}`;
    return { id: r.id, name, initials: initials(name), school: r.school, grade: r.grade, program: r.program, site: r.site, mentor: r.mentor, language: r.language, strip: s, rate: pct(p, a), last_seen: [...s].reverse().find((d) => d.mark === 'present')?.held_at ?? null, severity: r.severity && r.severity !== 'fine' ? r.severity : null, status: r.status, family_id: r.family_id, household_name: r.household_name, matched_alias: matchedAlias.get(r.id) ?? null };
  });
}

export async function kidDetail(env: Env, orgId: number, id: number, includePrivate = false): Promise<KidDetail | null> {
  const org = await getOrg(env, orgId);
  const period = currentQuarter(todayISO(env, org.time_zone), org.fiscal_year_start_month);
  const list = (await kidList(env, orgId, {}, includePrivate)).find((k) => k.id === id);
  const k = await one(env, `SELECT k.*, f.*, k.id kid_id, f.id fam_id FROM kids k JOIN families f ON f.id=k.family_id AND f.org_id=k.org_id WHERE k.id=? AND k.org_id=?`, id, orgId);
  if (!k || !list) return null;
  const privKidClause = includePrivate ? '' : ` AND ${notPrivateKidSql('k')}`;
  const privSessClause = includePrivate ? '' : ` AND ${notPrivateSessionSql('s')}`;
  const siblings = await all(env, `SELECT k.id, k.first_name, k.last_name, k.grade, k.program FROM kids k WHERE k.org_id=? AND k.family_id=? AND k.id!=?${privKidClause}`, orgId, k.fam_id, id);
  const signup = await one(env, `SELECT received_at, source FROM signups WHERE org_id=? AND kid_id=? ORDER BY received_at LIMIT 1`, orgId, id);
  const match = await one(env, `SELECT started_at FROM matches WHERE org_id=? AND kid_id=? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1`, orgId, id);
  const sess = await all(env, `SELECT a.*, s.held_at, s.site, s.program, s.photo_url FROM attendance a JOIN sessions s ON s.id=a.session_id AND s.org_id=a.org_id WHERE a.org_id=? AND a.kid_id=? AND s.status='confirmed'${privSessClause} ORDER BY s.held_at`, orgId, id);
  const aliasRows = await all(env, `SELECT * FROM aliases WHERE org_id=? AND entity='kid' AND entity_id=? AND source!='record' ORDER BY first_seen_at`, orgId, id);
  const aliasMap = new Map<string, { raw_text: string; source: string; dates: string[]; probability: number | null }>();
  for (const a of aliasRows) aliasMap.set(a.normalized, { raw_text: a.raw_text, source: a.source, dates: [md(a.first_seen_at)], probability: a.probability });
  for (const s of sess) { const n = normalize(s.raw_text || ''); const al = aliasMap.get(n); if (al && !al.dates.includes(md(s.held_at))) al.dates.push(md(s.held_at)); }
  const name = `${k.first_name} ${k.last_name}`;
  const months: KidDetail['calendar'] = [];
  const startMonth = Number(period.start.slice(5, 7));
  for (let i = 0; i < 3; i++) {
    const mIdx = (startMonth - 1 + i) % 12;
    const mm = String(mIdx + 1).padStart(2, '0');
    months.push({ month: MON_SHORT[mIdx], cells: list.strip.filter((d) => d.held_at.slice(5, 7) === mm).map((d) => ({ attendance_id: d.attendance_id, session_id: d.session_id, held_at: d.held_at, mark: d.mark, flagged: d.flagged })) });
  }
  const history: KidDetail['history'] = [];
  for (const f of await all(env, `SELECT * FROM followups WHERE org_id=? AND kid_id=? ORDER BY created_at DESC`, orgId, id)) {
    const missed = (JSON.parse(f.reason_json || '{}').missed || []) as string[];
    if (f.severity === 'urgent' || f.severity === 'call') history.push({ kind: f.severity, title: f.severity === 'urgent' ? 'Flagged Urgent' : 'Flagged for a call', detail: `${missed.length ? `Missed ${missed.map(md).join(', ')}. ` : ''}${f.draft_text ? `${LANG_NAME[f.language]} message drafted.` : ''}`, date: f.created_at });
    else history.push({ kind: 'watch', title: 'Marked "keep an eye"', detail: 'One miss. No call needed yet.', date: f.created_at });
    if (f.sent_at) history.push({ kind: 'sent', title: isDemo(env) ? 'Message sent on WhatsApp' : 'Email sent', detail: `To ${k.primary_contact_name}`, date: f.sent_at });
    if (f.replied_at) history.push({ kind: 'reply', title: 'Family replied', detail: '', date: f.replied_at });
  }
  for (const c of await all(env, `SELECT * FROM contacts WHERE org_id=? AND kid_id=?`, orgId, id)) history.push({ kind: 'contact', title: c.kind === 'reply' ? 'Family replied' : 'Called the family', detail: c.body || '', date: c.happened_at });
  for (const h of await all(env, `SELECT * FROM kid_status_history WHERE org_id=? AND kid_id=?`, orgId, id)) {
    const title = h.to_status === 'exited'
      ? 'Exited program'
      : h.to_school && h.to_school !== h.from_school
        ? `Changed school to ${h.to_school}`
        : `Status updated to ${h.to_status}`;
    history.push({ kind: 'school', title, detail: h.note || '', date: h.changed_at });
  }
  for (const m of await all(env, `SELECT x.*, m.full_name FROM matches x JOIN mentors m ON m.id=x.mentor_id AND m.org_id=x.org_id WHERE x.org_id=? AND x.kid_id=?`, orgId, id)) {
    history.push({ kind: 'match', title: `Matched with mentor ${m.full_name}`, detail: m.ended_at ? `Until ${md(m.ended_at)}` : '', date: m.started_at });
  }
  if (signup) history.push({ kind: 'signup', title: `Signed up on the ${signup.source === 'webform' ? 'web form' : signup.source}`, detail: `Linked to the ${k.household_name} family`, date: signup.received_at });
  history.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  const fu = await one(env, `SELECT id, status FROM followups WHERE org_id=? AND kid_id=? AND status IN ('open','sent') ORDER BY created_at DESC LIMIT 1`, orgId, id);
  return {
    ...list,
    family: { id: k.fam_id, household_name: k.household_name, guardian_name: k.primary_contact_name, relationship: k.relationship || 'Mom', phone: k.phone, language: k.language, neighborhood: k.neighborhood, siblings: siblings.map((s) => ({ id: s.id, name: `${s.first_name} ${s.last_name}`, grade: s.grade })), signed_up: signup?.received_at ?? null, signup_source: signup?.source ?? null },
    mentor_since: match?.started_at ?? null,
    sessions_count: list.strip.length, present_count: list.strip.filter((d) => d.mark === 'present').length,
    calendar: months,
    aliases: [...aliasMap.values()].filter((a) => normalize(a.raw_text) !== normalize(name) || a.source !== 'record').map((a) => ({ raw_text: a.raw_text, source: a.source === 'sheet' ? 'Sheet' : a.source === 'form' ? 'Sign-up form' : a.source === 'text' ? 'Text message' : 'Record', dates: a.dates.join(', '), probability: a.probability })),
    history,
    sessions: sess.map((s) => ({ attendance_id: s.id, session_id: s.session_id, held_at: s.held_at, site: s.site, program: s.program, row_index: s.row_index, raw_text: s.raw_text, mark: s.mark, probability: s.match_probability, photo_url: s.photo_url, bbox: parseBox(s.bbox) })),
    followup_id: fu?.id ?? null, followup_status: fu?.status ?? null,
    school_history: (await all(env, `SELECT * FROM kid_status_history WHERE org_id=? AND kid_id=? AND COALESCE(from_school,'') != COALESCE(to_school,'') AND COALESCE(to_school,'') != ''`, orgId, id)).map((h) => ({ from_school: h.from_school, to_school: h.to_school, changed_at: h.changed_at, note: h.note })),
  };
}

export async function familyList(env: Env, orgId: number, includePrivate = false): Promise<FamilyListItem[]> {
  const privKidClause = includePrivate ? '' : ` AND ${notPrivateKidSql('k')}`;
  const fams = await all(env, `SELECT f.*,
      (SELECT COUNT(*) FROM aliases a WHERE a.org_id=f.org_id AND a.entity='family' AND a.entity_id=f.id) ac,
      (SELECT COUNT(*) FROM followups fu JOIN kids k ON k.id=fu.kid_id AND k.org_id=fu.org_id WHERE fu.org_id=f.org_id AND fu.family_id=f.id AND fu.status='open' AND fu.severity IN ('call','urgent')${privKidClause}) openfu
    FROM families f
    WHERE f.org_id=? AND EXISTS (SELECT 1 FROM kids k WHERE k.org_id=f.org_id AND k.family_id=f.id${privKidClause})
    ORDER BY f.household_name`, orgId);
  const kids = await all(env, `SELECT k.family_id, k.first_name FROM kids k WHERE k.org_id=?${privKidClause}`, orgId);
  return fams.map((f) => ({ id: f.id, household_name: f.household_name, guardian_name: f.primary_contact_name, language: f.language, phone: f.phone, kids: kids.filter((k) => k.family_id === f.id).map((k) => k.first_name), alias_count: f.ac, open_followup: f.openfu > 0 }));
}

export async function familyDetail(env: Env, orgId: number, id: number, includePrivate = false): Promise<FamilyDetail | null> {
  const f = await one(env, `SELECT * FROM families WHERE id=? AND org_id=?`, id, orgId);
  if (!f) return null;
  const privKidClause = includePrivate ? '' : ` AND ${notPrivateKidSql('k')}`;
  const totalKids = (await one(env, `SELECT COUNT(*) n FROM kids WHERE org_id=? AND family_id=?`, orgId, id))?.n ?? 0;
  const kids = await all(env, `SELECT k.* FROM kids k WHERE k.org_id=? AND k.family_id=?${privKidClause}`, orgId, id);
  if (!includePrivate && totalKids > 0 && kids.length === 0) return null;
  const al = await all(env, `SELECT * FROM aliases WHERE org_id=? AND entity='family' AND entity_id=? ORDER BY first_seen_at`, orgId, id);
  const sources: FamilyDetail['sources'] = [];
  for (const a of al) {
    if (a.source === 'record') continue;
    let label = '', photo: string | null = null;
    const [kind, ref] = String(a.source_ref || '').split(':');
    if (a.source === 'form') { const s = await one(env, `SELECT received_at, source FROM signups WHERE id=? AND org_id=?`, Number(ref), orgId); label = s?.source && s.source !== 'webform' ? `Sign-up (${s.source})` : 'Sign-up form'; }
    if (a.source === 'sheet') {
      const s = await one(env, `SELECT id, held_at, program, photo_url FROM sessions WHERE id=? AND org_id=?`, Number(ref), orgId);
      if (s && !includePrivate && (await isSessionPrivate(env, orgId, s.id))) continue;
      label = `${s?.program === 'workshop' ? 'Workshop' : programLabel(s?.program ?? 'Attendance')} sheet · parent helper`;
      photo = s?.photo_url ?? null;
    }
    if (a.source === 'text') { const h = await one(env, `SELECT h.reported_at, m.full_name FROM hours h JOIN mentors m ON m.id=h.mentor_id AND m.org_id=h.org_id WHERE h.id=? AND h.org_id=?`, Number(ref), orgId); label = `Hours text from ${h?.full_name?.split(' ')[0] ?? 'a mentor'}`; }
    void kind;
    sources.push({ kind: a.source, label, date: a.first_seen_at, raw_text: a.raw_text, probability: a.probability, first: false, photo_url: photo, bbox: null });
  }
  const firstSignup = await one(env, `SELECT * FROM signups WHERE org_id=? AND family_id=? ORDER BY received_at LIMIT 1`, orgId, id);
  if (firstSignup) {
    const j = JSON.parse(firstSignup.raw_json);
    const g = `${j.guardian_first ?? ''} ${j.guardian_last ?? ''}`.trim();
    if (g && !sources.some((x) => normalize(x.raw_text) === normalize(g))) sources.push({ kind: 'form', label: firstSignup.source === 'webform' ? 'Sign-up form' : `Sign-up (${firstSignup.source})`, date: firstSignup.received_at, raw_text: g, probability: null, first: false, photo_url: null, bbox: null });
  }
  if (sources.length) { sources.sort((a, b) => a.date.localeCompare(b.date)); sources[0].first = true; }
  const changes = await all(env, `SELECT h.*, k.first_name, k.last_name FROM kid_status_history h JOIN kids k ON k.id=h.kid_id AND k.org_id=h.org_id WHERE h.org_id=? AND k.family_id=?${privKidClause} AND COALESCE(h.from_school,'') != COALESCE(h.to_school,'') AND COALESCE(h.to_school,'') != ''`, orgId, id);
  const fus = await all(env, `SELECT fu.*, k.first_name FROM followups fu JOIN kids k ON k.id=fu.kid_id AND k.org_id=fu.org_id WHERE fu.org_id=? AND fu.family_id=?${privKidClause} ORDER BY fu.created_at DESC`, orgId, id);
  const contactPrivClause = includePrivate ? '' : ` AND (c.kid_id IS NULL OR ${notPrivateKidSql('k')})`;
  const contacts = await all(
    env,
    `SELECT c.* FROM contacts c LEFT JOIN kids k ON k.id=c.kid_id AND k.org_id=c.org_id WHERE c.org_id=? AND c.family_id=?${contactPrivClause} ORDER BY c.happened_at DESC`,
    orgId,
    id,
  );
  return {
    id, household_name: f.household_name, guardian_name: f.primary_contact_name, relationship: f.relationship || 'Mom', phone: f.phone || '', email: f.email || null,
    email_consent_at: f.email_consent_at || null, email_consent_method: f.email_consent_method || null, email_consent_by: f.email_consent_by || null, email_unsubscribed_at: f.email_unsubscribed_at || null,
    language: f.language, neighborhood: f.neighborhood, address: f.address,
    kids: kids.map((k) => ({ id: k.id, name: `${k.first_name} ${k.last_name}`, grade: k.grade, school: k.school, program: k.program, site: k.site, status: k.status })),
    sources,
    school_changes: changes.map((h) => ({ kid_name: `${h.first_name} ${h.last_name}`, from_school: h.from_school, to_school: h.to_school, changed_at: h.changed_at, note: h.note })),
    followups: fus.map((x) => { const missed = (JSON.parse(x.reason_json || '{}').missed || []) as string[]; return { id: x.id, kid_name: x.first_name, severity: x.severity, status: x.status, summary: `${x.first_name} · ${missed.length} missed${x.draft_text ? ` · ${LANG_NAME[x.language]} message ${x.sent_at ? 'sent' : 'drafted'}` : ''}`, date: x.created_at }; }),
    contacts: contacts.map((c) => ({ kind: c.kind, body: c.body, date: c.happened_at })),
  };
}

export async function mentorList(env: Env, orgId: number, includePrivate = false): Promise<MentorListItem[]> {
  const org = await getOrg(env, orgId);
  const period = currentQuarter(todayISO(env, org.time_zone), org.fiscal_year_start_month);
  const privKidClause = includePrivate ? '' : ` AND ${notPrivateKidSql('k')}`;
  const privHoursClause = includePrivate ? '' : ` AND ${notPrivateHoursSql('h')}`;
  const ms = await all(env, `SELECT m.*,
      (SELECT SUM(h.hours) FROM hours h WHERE h.org_id=m.org_id AND h.mentor_id=m.id AND h.superseded_by IS NULL${privHoursClause} AND h.held_on BETWEEN ? AND ?) hrs,
      (SELECT COUNT(DISTINCT h.session_id) FROM hours h WHERE h.org_id=m.org_id AND h.mentor_id=m.id AND h.session_id IS NOT NULL${privHoursClause}) sess,
      (SELECT COUNT(*) FROM hours h WHERE h.org_id=m.org_id AND h.mentor_id=m.id AND h.superseded_by IS NOT NULL${privHoursClause}) dupes
    FROM mentors m WHERE m.org_id=? ORDER BY hrs DESC`, period.start, period.end, orgId);
  const kids = await all(env, `SELECT x.mentor_id, k.id, k.first_name, k.last_name FROM matches x JOIN kids k ON k.id=x.kid_id AND k.org_id=x.org_id WHERE x.org_id=? AND x.ended_at IS NULL${privKidClause}`, orgId);
  return ms.map((m) => ({ id: m.id, name: m.full_name, initials: initials(m.full_name), phone: m.phone, kids: kids.filter((k) => k.mentor_id === m.id).map((k) => ({ id: k.id, name: `${k.first_name} ${k.last_name}` })), hours: Math.round((m.hrs || 0) * 10) / 10, sessions: m.sess, dupes: m.dupes }));
}

export async function mentorDetail(env: Env, orgId: number, id: number, includePrivate = false): Promise<MentorDetail | null> {
  const base = (await mentorList(env, orgId, includePrivate)).find((m) => m.id === id);
  if (!base) return null;
  const privHoursClause = includePrivate ? '' : ` AND ${notPrivateHoursSql('h')}`;
  const rows = await all(env, `SELECT h.* FROM hours h WHERE h.org_id=? AND h.mentor_id=?${privHoursClause} ORDER BY h.held_on DESC, h.reported_at`, orgId, id);
  return { ...base, entries: rows.map((h) => ({ id: h.id, date: h.held_on, site: h.site ? shortSite(env, h.site) : 'Event', program: h.program, hours: h.hours, source: h.source, raw_text: h.raw_text, status: h.superseded_by ? 'duplicate' : 'counted', note: h.superseded_by ? 'Reported twice, counted once' : h.note })) };
}

export async function signupList(env: Env, orgId: number, includePrivate = false): Promise<SignupItem[]> {
  const priv = includePrivate ? null : await privateProgramKeys(env, orgId);
  const privKidClause = includePrivate ? '' : ` AND (s.kid_id IS NULL OR ${notPrivateKidSql('k')})`;
  const rows = await all(env, `SELECT s.*, k.first_name kf, k.last_name kl, f.household_name
    FROM signups s
    LEFT JOIN kids k ON k.id=s.kid_id AND k.org_id=s.org_id
    LEFT JOIN families f ON f.id=s.family_id AND f.org_id=s.org_id
    WHERE s.org_id=?${privKidClause} ORDER BY s.received_at DESC, s.id DESC`, orgId);
  return rows.flatMap((s) => {
    const j = JSON.parse(s.raw_json);
    const rawProgId = j.program_id != null && Number.isFinite(Number(j.program_id)) ? Number(j.program_id) : null;
    if (priv?.isPrivate(rawProgId, j.program)) return [];
    return [{ id: s.id, received_at: s.received_at, source: s.source, guardian: `${j.guardian_first} ${j.guardian_last}`.trim(), kid: `${j.kid_first} ${j.kid_last}`.trim(), phone: j.phone ?? null, language: j.language ?? null, resolve_probability: s.resolve_probability, status: s.status, family_id: s.family_id, kid_id: s.kid_id, matched_to: s.status === 'linked' && s.kf ? `${s.kf} ${s.kl} · ${s.household_name} family` : s.status === 'review' ? (j.note || `Maybe the ${s.household_name ?? ''} family`).trim() : null }];
  });
}

/* ---------------- Report ---------------- */
export async function report(env: Env, orgId: number, query: PeriodQuery = {}, includePrivate = false): Promise<ReportResponse> {
  const org = await getOrg(env, orgId);
  const today = todayISO(env, org.time_zone);
  const period = resolveReportPeriod(env, org, query);
  const quarters = availableQuarters(today, org.fiscal_year_start_month, 4);
  const { rateRows, weekly, quarterRate, U } = await quarterStats(env, orgId, period);
  const served = await all(env, `SELECT DISTINCT a.kid_id, k.program, k.site, k.family_id, f.language
    FROM attendance a
    JOIN sessions s ON s.id=a.session_id AND s.org_id=a.org_id
    JOIN kids k ON k.id=a.kid_id AND k.org_id=a.org_id
    JOIN families f ON f.id=k.family_id AND f.org_id=k.org_id
    WHERE a.org_id=? AND a.mark='present' AND s.held_at BETWEEN ? AND ? AND s.status='confirmed'`, orgId, period.start, period.end);
  const servedBySession = await all(env, `SELECT DISTINCT a.kid_id, s.program, s.site
    FROM attendance a JOIN sessions s ON s.id=a.session_id AND s.org_id=a.org_id
    WHERE a.org_id=? AND a.mark='present' AND s.held_at BETWEEN ? AND ? AND s.status='confirmed'`, orgId, period.start, period.end);
  const kidsServed = new Set(served.map((r) => r.kid_id)).size;
  const families = new Set(served.map((r) => r.family_id)).size;
  const sess = await all(env, `SELECT program, site, COUNT(*) n FROM sessions WHERE org_id=? AND held_at BETWEEN ? AND ? AND status='confirmed' GROUP BY program, site`, orgId, period.start, period.end);
  const totalSessions = sess.reduce((s, r) => s + r.n, 0);
  const places = new Set(sess.map((r) => r.site)).size;
  const hs = await hoursStats(env, orgId, period);
  const fs = await followupStats(env, orgId, period);
  const matchesActive = (await one(env, `SELECT COUNT(*) n FROM matches WHERE org_id=? AND started_at <= ? AND (ended_at IS NULL OR ended_at > ?)`, orgId, period.end, period.end))?.n ?? 0;
  const matchesNew = (await one(env, `SELECT COUNT(*) n FROM matches WHERE org_id=? AND started_at BETWEEN ? AND ?`, orgId, period.start, period.end))?.n ?? 0;
  const activeMentors = (await one(env, `SELECT COUNT(DISTINCT mentor_id) n FROM matches WHERE org_id=? AND ended_at IS NULL`, orgId))?.n ?? 0;
  const priv = includePrivate ? null : await privateProgramKeys(env, orgId);
  const privSessClause = includePrivate ? '' : ` AND ${notPrivateSessionSql('s')}`;
  const sheets = (await one(env, `SELECT COUNT(*) n FROM sessions s WHERE s.org_id=?${privSessClause} AND s.status='confirmed' AND s.held_at BETWEEN ? AND ?`, orgId, period.start, period.end))?.n ?? 0;
  const rowsRead = (await one(env, `SELECT COUNT(*) n FROM attendance a JOIN sessions s ON s.id=a.session_id AND s.org_id=a.org_id WHERE a.org_id=?${privSessClause} AND s.status='confirmed' AND s.held_at BETWEEN ? AND ?`, orgId, period.start, period.end))?.n ?? 0;
  const rowsConfirmed = (await one(env, `SELECT COUNT(*) n FROM attendance a JOIN sessions s ON s.id=a.session_id AND s.org_id=a.org_id WHERE a.org_id=?${privSessClause} AND a.confirmed_at IS NOT NULL AND a.kid_id IS NOT NULL AND s.held_at BETWEEN ? AND ?`, orgId, period.start, period.end))?.n ?? 0;
  const linked = (await one(env, `SELECT COUNT(*) n FROM attendance a JOIN sessions s ON s.id=a.session_id AND s.org_id=a.org_id WHERE a.org_id=?${privSessClause} AND s.photo_url IS NOT NULL AND s.held_at BETWEEN ? AND ?`, orgId, period.start, period.end))?.n ?? 0;
  const aliasesLearned = (await one(env, `SELECT COUNT(*) n FROM aliases WHERE org_id=? AND source IN ('sheet','form','text') AND first_seen_at BETWEEN ? AND ?`, orgId, period.start, period.end + 'T23:59:59'))?.n ?? 0;
  const unresolved = (await one(env, `SELECT COUNT(*) n FROM attendance a JOIN sessions s ON s.id=a.session_id AND s.org_id=a.org_id WHERE a.org_id=?${privSessClause} AND a.kid_id IS NULL AND s.held_at BETWEEN ? AND ?`, orgId, period.start, period.end))?.n ?? 0;
  const signupsSince = addDays(period.start, -30);
  const signups = (await one(env, `SELECT COUNT(*) n FROM signups WHERE org_id=? AND received_at BETWEEN ? AND ?`, orgId, signupsSince, period.end + 'T23:59:59'))?.n ?? 0;
  const snap = await one(env, `SELECT id, built_at FROM report_snapshots WHERE org_id=? AND quarter_label=? AND period_start=? AND period_end=? ORDER BY built_at DESC LIMIT 1`, orgId, period.key, period.start, period.end);

  const rateFor = (filter: (r: Row) => boolean) => { const rs = rateRows.filter(filter); return pct(rs.reduce((s, r) => s + r.p, 0), rs.reduce((s, r) => s + r.ab, 0)); };
  const kidsFor = (filter: (r: Row) => boolean) => new Set(servedBySession.filter(filter).map((r) => r.kid_id)).size;
  const sessFor = (filter: (r: Row) => boolean) => sess.filter(filter).reduce((s, r) => s + r.n, 0);
  const programs = [...new Set(sess.map((r) => r.program))];
  const sites = [...new Set(sess.map((r) => r.site))];
  const byProgram: Breakdown[] = programs.map((p) => ({ label: programLabel(p), rate: rateFor((r) => r.program === p), kids: kidsFor((r) => r.program === p), sessions: sessFor((r) => r.program === p), evidence_ref: `attendance:program:${p}`, locked: !!priv?.isPrivate(null, p) }));
  const bySite: Breakdown[] = sites.map((s) => ({ label: shortSite(env, s), rate: rateFor((r) => r.site === s), kids: kidsFor((r) => r.site === s), sessions: sessFor((r) => r.site === s), evidence_ref: `attendance:site:${s}`, locked: isDemo(env) && s === 'Tidepath office' }));
  const byLanguage: Breakdown[] = (['es', 'ht', 'en'] as Lang[]).map((l) => ({ label: LANG_NAME[l], rate: null, kids: new Set(served.filter((r) => r.language === l).map((r) => r.kid_id)).size, sessions: 0, evidence_ref: `language:${l}` }));
  const spark = weekly.map((w) => w.rate);
  // cumulative kids served by week for the sparkline
  const firstSeen = new Map<number, string>();
  for (const r of await all(env, `SELECT a.kid_id, MIN(s.held_at) d FROM attendance a JOIN sessions s ON s.id=a.session_id AND s.org_id=a.org_id WHERE a.org_id=? AND a.mark='present' AND s.held_at BETWEEN ? AND ? GROUP BY a.kid_id`, orgId, period.start, period.end)) firstSeen.set(r.kid_id, r.d);
  const cum = weekly.map((w) => [...firstSeen.values()].filter((d) => d <= addDays(w.week, 6)).length);
  const hoursByWeek = (await all(env, `SELECT held_on, SUM(hours) h FROM hours WHERE org_id=? AND superseded_by IS NULL AND held_on BETWEEN ? AND ? GROUP BY held_on ORDER BY held_on`, orgId, period.start, period.end));
  let acc = 0; const hoursCum = weekly.map((w) => { acc = hoursByWeek.filter((h) => h.held_on <= addDays(w.week, 6)).reduce((s, h) => s + h.h, 0); return Math.round(acc); });
  return {
    quarter: period.key, label: period.label, period: { start: period.start, end: period.end }, org: org.name,
    available_quarters: quarters,
    generated_from: { sheets, signups, hours_entries: hs.entries },
    traced: { linked, total: rowsRead },
    kpis: [
      { key: 'kids_served', label: 'Kids served', value: String(kidsServed), sub: `from ${families} ${families === 1 ? 'family' : 'families'}`, evidence_ref: 'kids_served', spark: cum },
      { key: 'attendance', label: 'Showed up', value: `${Math.round(quarterRate)}%`, sub: `${U} unclear mark${U === 1 ? '' : 's'} left out`, evidence_ref: 'attendance:all', spark },
      { key: 'sessions', label: 'Sessions held', value: String(totalSessions), sub: `at ${places} ${places === 1 ? 'place' : 'places'}`, evidence_ref: 'sessions', spark: weekly.map(() => 1) },
      { key: 'hours', label: 'Volunteer hours', value: String(hs.total), sub: `${hs.dupes} duplicate${hs.dupes === 1 ? '' : 's'} removed`, evidence_ref: 'hours', spark: hoursCum },
    ],
    families_served: families,
    by: { program: byProgram, site: bySite, language: byLanguage },
    followups: { flagged: fs.flagged, reached: fs.reached, back_within_2w: fs.back, median_days: fs.median, evidence_ref: 'followups' },
    mentoring: { active_matches: matchesActive, new_matches: matchesNew, active_mentors: activeMentors, avg_hours: activeMentors && hs.mentors ? Math.round((hs.rows.filter((r) => r.hrs > 0).reduce((s, r) => s + r.hrs, 0) / hs.mentors) * 10) / 10 : 0, evidence_ref: 'matches' },
    data_quality: { sheets, rows_read: rowsRead, rows_confirmed: rowsConfirmed, aliases_learned: aliasesLearned, unresolved, confirmed_pct: rowsRead ? Math.round((rowsConfirmed / rowsRead) * 100) : 0 },
    snapshot: snap ? { id: snap.id, built_at: snap.built_at } : null,
  };
}

export async function evidence(env: Env, orgId: number, ref: string, query: PeriodQuery = {}, includePrivate = false): Promise<EvidenceResponse> {
  const org = await getOrg(env, orgId);
  const period = resolveReportPeriod(env, org, query);
  const priv = includePrivate ? null : await privateProgramKeys(env, orgId);
  const privKidClause = includePrivate ? '' : ` AND ${notPrivateKidSql('k')}`;
  const privHoursClause = includePrivate ? '' : ` AND ${notPrivateHoursSql('h')}`;
  const parts = ref.split(':');
  const base = `SELECT s.id, s.held_at, s.site, s.program, s.program_id, s.photo_url, m.full_name fac, SUM(a.mark='present') p, SUM(a.mark='absent') ab, SUM(a.mark='unclear') u
    FROM sessions s
    LEFT JOIN attendance a ON a.session_id=s.id AND a.org_id=s.org_id AND a.kid_id IS NOT NULL
    LEFT JOIN mentors m ON m.id=s.facilitator_mentor_id AND m.org_id=s.org_id
    WHERE s.org_id=? AND s.held_at BETWEEN ? AND ? AND s.status='confirmed'`;
  let sql = base, binds: unknown[] = [orgId, period.start, period.end], title = '', recFilter = '', recBinds: unknown[] = [];
  if (parts[0] === 'attendance' || parts[0] === 'sessions') {
    if (parts[1] === 'program') { const progVal = parts.slice(2).join(':'); sql += ' AND lower(s.program)=lower(?)'; binds.push(progVal); title = programLabel(progVal); }
    if (parts[1] === 'site') { const siteVal = parts.slice(2).join(':'); sql += ' AND s.site=?'; binds.push(siteVal); title = shortSite(env, siteVal); }
  }
  if (parts[0] === 'data_quality') { recFilter = ' AND a.kid_id IS NULL'; }
  if (parts[0] === 'language') { recFilter = ` AND a.mark='present' AND f.language=?`; recBinds = [parts[1]]; }
  if (parts[0] === 'kids_served') { recFilter = ` AND a.mark='present'`; }
  sql += ' GROUP BY s.id ORDER BY s.held_at DESC';
  const sessions = await all(env, sql, ...binds);
  const privateSessions = priv ? sessions.filter((s) => priv.isPrivate(s.program_id, s.program)) : [];
  const visible = priv ? sessions.filter((s) => !priv.isPrivate(s.program_id, s.program)) : sessions;
  const P = sessions.reduce((s, r) => s + (r.p || 0), 0), A = sessions.reduce((s, r) => s + (r.ab || 0), 0), Un = sessions.reduce((s, r) => s + (r.u || 0), 0);
  const ids = visible.map((s) => s.id);
  let records: EvidenceResponse['records'] = [];
  if (parts[0] === 'hours') {
    const hrs = await all(env, `SELECT h.*, m.full_name FROM hours h JOIN mentors m ON m.id=h.mentor_id AND m.org_id=h.org_id WHERE h.org_id=?${privHoursClause} AND h.held_on BETWEEN ? AND ? ORDER BY (h.superseded_by IS NOT NULL) DESC, h.held_on DESC LIMIT 80`, orgId, period.start, period.end);
    const hs = await hoursStats(env, orgId, period);
    return { ref, title: 'Volunteer hours', value: String(hs.total), formula: `Sum of ${hs.entries - hs.dupes} hours entries. ${hs.dupes} entr${hs.dupes === 1 ? 'y' : 'ies'} for the same mentor, date, site and program counted once.`, summary: `${hs.mentors} volunteers · ${hs.entries} entries`, sessions: [],
      records: hrs.map((h) => ({ session_id: h.session_id, held_at: h.held_on, site: h.site ? shortSite(env, h.site) : 'Event', row_index: null, raw_text: h.raw_text, mark: null, kid_name: `${h.full_name} · ${h.hours} h · ${h.source}`, probability: null, photo_url: null, bbox: null, confirmed_at: h.reported_at, note: h.superseded_by ? 'Reported twice, counted once' : h.note ?? undefined })) };
  }
  if (parts[0] === 'followups' || parts[0] === 'matches') {
    const isF = parts[0] === 'followups';
    const rows = isF
      ? await all(env, `SELECT fu.*, k.first_name, k.last_name, (SELECT MIN(happened_at) FROM contacts c WHERE c.org_id=fu.org_id AND c.followup_id=fu.id) contact_at FROM followups fu JOIN kids k ON k.id=fu.kid_id AND k.org_id=fu.org_id WHERE fu.org_id=?${privKidClause} AND fu.severity IN ('call','urgent') AND fu.created_at BETWEEN ? AND ? ORDER BY fu.created_at DESC`, orgId, period.start, period.end + 'T23:59:59')
      : await all(env, `SELECT x.*, k.first_name, k.last_name, m.full_name FROM matches x JOIN kids k ON k.id=x.kid_id AND k.org_id=x.org_id JOIN mentors m ON m.id=x.mentor_id AND m.org_id=x.org_id WHERE x.org_id=?${privKidClause} ORDER BY x.started_at DESC`, orgId);
    const fs = await followupStats(env, orgId, period);
    return { ref, title: isF ? 'Kids who started missing' : 'Mentor matches', value: isF ? `${fs.flagged} flagged` : `${rows.filter((r) => !r.ended_at).length} active`,
      formula: isF ? `A flag is raised at the second missed session in a row, or the third in a month. Reached = a call, a reply, or a closed follow-up.` : `Active = started on or before ${md(period.end)} and not ended.`,
      summary: isF ? `${fs.reached} reached · median ${fs.median ?? 'none'} days from first miss to contact` : '', sessions: [],
      records: rows.map((r) => ({ session_id: 0, held_at: (isF ? r.created_at : r.started_at).slice(0, 10), site: '', row_index: null, raw_text: null, mark: null, kid_name: isF ? `${r.first_name} ${r.last_name} · ${r.status}${r.contact_at ? ` · reached ${md(r.contact_at)}` : ''}` : `${r.first_name} ${r.last_name} ↔ ${r.full_name}${r.ended_at ? ` (ended ${md(r.ended_at)})` : ''}`, probability: null, photo_url: null, bbox: null, confirmed_at: null })) };
  }
  if (ids.length) {
    const recPrivClause = includePrivate ? '' : ` AND (a.kid_id IS NULL OR ${notPrivateKidSql('k')})`;
    records = (await all(env, `SELECT a.*, s.held_at, s.site, s.photo_url, k.first_name, k.last_name
      FROM attendance a
      JOIN sessions s ON s.id=a.session_id AND s.org_id=a.org_id
      LEFT JOIN kids k ON k.id=a.kid_id AND k.org_id=a.org_id
      LEFT JOIN families f ON f.id=k.family_id AND f.org_id=k.org_id
      WHERE a.org_id=? AND a.session_id IN (${ids.map(() => '?').join(',')})${recPrivClause}${recFilter} ORDER BY s.held_at DESC, a.row_index LIMIT 400`, orgId, ...ids, ...recBinds))
      .map((a) => ({ session_id: a.session_id, held_at: a.held_at, site: shortSite(env, a.site), row_index: a.row_index, raw_text: a.raw_text, mark: a.mark as Mark, kid_name: a.first_name ? `${a.first_name} ${a.last_name}` : null, probability: a.match_probability, photo_url: a.photo_url, bbox: parseBox(a.bbox), confirmed_at: a.confirmed_at, note: a.kid_id ? undefined : 'No enrolled kid matched; left out of every count' }));
  }
  const sessOut = visible.map((s) => ({ session_id: s.id, held_at: s.held_at, site: shortSite(env, s.site), program: s.program, facilitator: s.fac, present: s.p || 0, absent: s.ab || 0, unclear: s.u || 0, rate: pct(s.p || 0, s.ab || 0), photo_url: s.photo_url }));
  const rate = pct(P, A);
  const privateNote = privateSessions.length ? `. Private programs: ${privateSessions.length} session${privateSessions.length === 1 ? '' : 's'} counted in aggregate totals only, no names shown.` : '';
  if (parts[0] === 'sessions') return { ref, title: 'Sessions held', value: String(sessions.length), formula: `Every confirmed session between ${md(period.start)} and ${md(period.end)}${privateNote || '.'}`, summary: `${visible.length} sheets photographed`, sessions: sessOut, records: [] };
  if (parts[0] === 'kids_served' || parts[0] === 'language') {
    const kidsN = new Set(records.filter((r) => r.kid_name).map((r) => r.kid_name)).size;
    return { ref, title: parts[0] === 'language' ? `Kids from ${LANG_NAME[parts[1]]}-speaking families` : 'Kids served', value: String(kidsN), formula: 'Unique kids marked present on at least one sheet in this period' + (privateNote || '.'), summary: `${records.length} present marks across ${visible.length} sheets`, sessions: sessOut, records };
  }
  if (parts[0] === 'data_quality') return { ref, title: 'Lines left out', value: String(records.length), formula: 'Names on a sheet that no enrolled kid matched and staff chose to skip. They are not counted anywhere.', summary: '', sessions: sessOut.filter((s) => records.some((r) => r.session_id === s.session_id)), records };
  return { ref, title: `Showed up${title ? ` · ${title}` : ''}`, value: rate !== null ? `${Math.round(rate)}%` : '0%', formula: `${P} here ÷ (${P} here + ${A} missed)${Un ? ` · ${Un} unclear left out` : ''}${privateNote}`, summary: `${visible.length} sheets · ${records.length} lines`, sessions: sessOut, records };
}

export async function search(env: Env, orgId: number, q: string, includePrivate = false): Promise<SearchResult[]> {
  const n = normalize(q);
  if (!n) return [];
  const out: SearchResult[] = [];
  for (const k of (await kidList(env, orgId, { q }, includePrivate)).slice(0, 8)) out.push({ kind: 'kid', id: k.id, title: k.name, sub: `${k.grade} · ${k.school}`, matched: k.matched_alias, href: `/people/kids/${k.id}` });
  const privFamClause = includePrivate ? '' : ` AND ${notPrivateOnlyFamilySql('f')}`;
  const fams = await all(env, `SELECT DISTINCT f.id, f.household_name, f.primary_contact_name, a.raw_text FROM families f JOIN aliases a ON a.entity='family' AND a.entity_id=f.id AND a.org_id=f.org_id WHERE f.org_id=?${privFamClause} AND (a.normalized LIKE ? OR replace(a.normalized,' ','') LIKE ?) LIMIT 6`, orgId, `%${n}%`, `%${n.replace(/ /g, '')}%`);
  for (const f of fams) if (!out.some((o) => o.kind === 'family' && o.id === f.id)) out.push({ kind: 'family', id: f.id, title: `${f.household_name} family`, sub: f.primary_contact_name, matched: normalize(f.raw_text) !== normalize(f.primary_contact_name) ? f.raw_text : null, href: `/people/families/${f.id}` });
  for (const m of await all(env, `SELECT id, full_name FROM mentors WHERE org_id=? AND lower(full_name) LIKE ? LIMIT 4`, orgId, `%${n}%`)) out.push({ kind: 'mentor', id: m.id, title: m.full_name, sub: 'Mentor', matched: null, href: `/people/mentors/${m.id}` });
  return out;
}

export function severityFromScore(s: number): Severity { return s >= 2.5 ? 'urgent' : s >= 1.5 ? 'call' : s >= 0.7 ? 'watch' : 'fine'; }
