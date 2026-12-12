// Connected tools. Exports (CSV, calendar) are real files; Mailchimp / QuickBooks / CRM run against sandbox endpoints that
// compute exactly what would be sent and record the sync, without calling the third-party service.
import type { Integration } from '../../shared/types';
import { getOrg } from './org';
import { currentQuarter } from './periods';
import { notPrivateHoursSql, notPrivateKidSql, notPrivateOnlyFamilySql, notPrivateSessionSql } from './privacy';
import { type Env, HttpError, isDemo, nowISO, programLabel, shortSite, todayISO, LANG_NAME } from './util';

type Row = Record<string, any>;
const ACTIONS: Record<string, Integration['actions']> = {
  whatsapp: [{ label: 'Download message log', method: 'GET', href: '/api/export/messages.csv', download: true }],
  sms: [{ label: 'Download message log', method: 'GET', href: '/api/export/messages.csv', download: true }],
  webform: [{ label: 'Open the sign-up form', method: 'GET', href: '/signup' }, { label: 'Import a spreadsheet', method: 'GET', href: '/people?tab=signups' }],
  sheets: [{ label: 'Download program tracker (.csv)', method: 'GET', href: '/api/export/tracker.csv', download: true }, { label: 'Download volunteer hours (.csv)', method: 'GET', href: '/api/export/hours.csv', download: true }],
  mailchimp: [{ label: 'Sync audience now', method: 'POST', href: '/api/integrations/mailchimp/sync' }, { label: 'Download audience (.csv)', method: 'GET', href: '/api/export/audience.csv', download: true }],
  calendar: [{ label: 'Download calendar (.ics)', method: 'GET', href: '/api/calendar.ics', download: true }],
  quickbooks: [{ label: 'Prepare in-kind entry', method: 'POST', href: '/api/integrations/quickbooks/post' }],
  crm: [{ label: 'Share quarterly outcomes', method: 'POST', href: '/api/integrations/crm/push' }],
};

export async function list(env: Env, orgId: number): Promise<Integration[]> {
  const rows = (await env.DB.prepare(`SELECT * FROM integrations WHERE org_id=? ORDER BY rowid`).bind(orgId).all()).results as Row[];
  return rows.map((r) => ({ key: r.key, name: r.name, kind: r.kind, status: r.status, mode: r.mode, detail: r.detail, last_sync_at: r.last_sync_at, last_result: r.last_result, actions: ACTIONS[r.key] || [] }));
}

/** Neutralizes spreadsheet formula injection (=, +, -, @, tab, CR) and quotes RFC 4180 CSV cells. */
export function csvCell(v: string | number | null | undefined): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Escapes RFC 5545 TEXT values (\, ;, ,, and line breaks). */
export function icsEscape(text: string | null | undefined): string {
  return String(text ?? '')
    .replace(/\r\n|\r/g, '\n')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

/** Folds an iCalendar content line per RFC 5545 §3.1 (max 75 UTF-8 octets per line, CRLF + space continuation). */
export function icsFoldLine(line: string): string {
  const enc = new TextEncoder();
  const out: string[] = [];
  let current = '';
  let bytes = 0;
  let limit = 75;
  for (const ch of line) {
    const chBytes = enc.encode(ch).length;
    if (bytes + chBytes > limit && current.length > 0) {
      out.push(current);
      current = ch;
      bytes = chBytes;
      limit = 74; // continuation lines begin with a single space (1 byte)
    } else {
      current += ch;
      bytes += chBytes;
    }
  }
  if (current.length > 0 || out.length === 0) out.push(current);
  return out.join('\r\n ');
}

const csv = (rows: (string | number | null)[][]) => rows.map((r) => r.map((v) => csvCell(v)).join(',')).join('\n') + '\n';

export async function exportFile(
  env: Env,
  orgId: number,
  name: string,
  includePrivate = false,
): Promise<{ body: string; type: string; filename: string }> {
  const org = await getOrg(env, orgId);
  const q = currentQuarter(todayISO(env, org.time_zone), org.fiscal_year_start_month);
  const prefix = isDemo(env) ? 'tidepath' : org.slug;
  if (name === 'tracker.csv') {
    const privClause = includePrivate ? '' : ` AND ${notPrivateSessionSql('s')} AND ${notPrivateKidSql('k')}`;
    const rows = (await env.DB.prepare(`SELECT s.held_at, s.program, s.site, k.first_name, k.last_name, k.grade, k.school, a.mark, a.raw_text, a.match_probability, f.household_name, f.primary_contact_name, f.phone, f.language,
        (SELECT m.full_name FROM matches x JOIN mentors m ON m.id=x.mentor_id AND m.org_id=x.org_id WHERE x.org_id=k.org_id AND x.kid_id=k.id AND x.ended_at IS NULL LIMIT 1) mentor
      FROM attendance a
      JOIN sessions s ON s.id=a.session_id AND s.org_id=a.org_id
      JOIN kids k ON k.id=a.kid_id AND k.org_id=a.org_id
      JOIN families f ON f.id=k.family_id AND f.org_id=k.org_id
      WHERE a.org_id=?${privClause} AND s.status='confirmed'
      ORDER BY s.held_at, s.site, a.row_index`).bind(orgId).all()).results as Row[];
    await env.DB.prepare(`UPDATE integrations SET last_sync_at=?, last_result=? WHERE org_id=? AND key='sheets'`).bind(nowISO(env, org.time_zone), `Exported ${new Set(rows.map((r) => r.first_name + r.last_name)).size} kids, ${rows.length} attendance lines`, orgId).run();
    return { filename: `${prefix}-program-tracker-${q.key}.csv`, type: 'text/csv', body: csv([['Date', 'Program', 'Site', 'Kid', 'Grade', 'School', 'Mark', 'Written on sheet as', 'Match', 'Family', 'Guardian', 'Phone', 'Language', 'Mentor'],
      ...rows.map((r) => [r.held_at, programLabel(r.program), shortSite(env, r.site), `${r.first_name} ${r.last_name}`, r.grade, r.school, r.mark, r.raw_text, r.match_probability, r.household_name, r.primary_contact_name, r.phone, LANG_NAME[r.language], r.mentor])]) };
  }
  if (name === 'hours.csv') {
    const privClause = includePrivate ? '' : ` AND ${notPrivateHoursSql('h')}`;
    const rows = (await env.DB.prepare(`SELECT h.*, m.full_name FROM hours h JOIN mentors m ON m.id=h.mentor_id AND m.org_id=h.org_id WHERE h.org_id=?${privClause} ORDER BY h.held_on`).bind(orgId).all()).results as Row[];
    return { filename: `${prefix}-volunteer-hours-${q.key}.csv`, type: 'text/csv', body: csv([['Date', 'Volunteer', 'Hours', 'Site', 'Program', 'Reported via', 'Reported at', 'Counted', 'Note'], ...rows.map((h) => [h.held_on, h.full_name, h.hours, h.site ? shortSite(env, h.site) : 'Event', h.program, h.source, h.reported_at, h.superseded_by ? 'no' : 'yes', h.superseded_by ? 'Reported twice, counted once' : h.note ?? h.raw_text])]) };
  }
  if (name === 'messages.csv') {
    const privClause = includePrivate
      ? ''
      : ` AND ${notPrivateOnlyFamilySql('f')} AND (ms.followup_id IS NULL OR EXISTS (
          SELECT 1 FROM followups fu JOIN kids k ON k.id=fu.kid_id AND k.org_id=fu.org_id
          WHERE fu.id=ms.followup_id AND fu.org_id=ms.org_id AND ${notPrivateKidSql('k')}
        ))`;
    const rows = (await env.DB.prepare(`SELECT ms.*, f.household_name
      FROM messages ms
      JOIN families f ON f.id=ms.family_id AND f.org_id=ms.org_id
      WHERE ms.org_id=?${privClause}
      ORDER BY ms.created_at`).bind(orgId).all()).results as Row[];
    return { filename: `${prefix}-messages.csv`, type: 'text/csv', body: csv([['Time', 'Direction', 'Channel', 'Family', 'To', 'Provider id', 'Status', 'Message'], ...rows.map((m) => [m.created_at, m.direction, m.channel, m.household_name, m.to_number || m.to_email, m.provider_message_id, m.status, m.body])]) };
  }
  if (name === 'audience.csv') {
    const rows = await audience(env, orgId, includePrivate);
    return { filename: `${prefix}-family-audience.csv`, type: 'text/csv', body: csv([['Email', 'Phone', 'First name', 'Last name', 'Language', 'Tags'], ...rows.map((r) => [r.email, r.phone, r.first, r.last, r.lang, r.tags.join('; ')])]) };
  }
  throw new HttpError(404, 'no_export', 'No such export.');
}

async function audience(env: Env, orgId: number, includePrivate = false) {
  const privClause = includePrivate ? '' : ` AND ${notPrivateKidSql('k')}`;
  const fams = (await env.DB.prepare(`SELECT f.*, GROUP_CONCAT(DISTINCT k.program) progs, GROUP_CONCAT(DISTINCT k.site) sites FROM families f JOIN kids k ON k.family_id=f.id AND k.org_id=f.org_id WHERE f.org_id=?${privClause} GROUP BY f.id`).bind(orgId).all()).results as Row[];
  return fams.map((f) => { const [first, ...rest] = String(f.primary_contact_name).split(' '); return { email: f.email || '', phone: f.phone, first, last: rest.join(' '), lang: LANG_NAME[f.language], tags: [`lang:${f.language}`, ...String(f.progs || '').split(',').filter(Boolean).map((p) => `program:${p}`), ...String(f.sites || '').split(',').filter(Boolean).map((s) => `site:${shortSite(env, s)}`)] }; });
}

export async function calendar(env: Env, orgId: number, includePrivate = false): Promise<string> {
  const org = await getOrg(env, orgId);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:-//AttendClear//${icsEscape(org.name)}//EN`,
    `X-WR-CALNAME:${icsEscape(`${org.name} sessions`)}`,
    `X-WR-TIMEZONE:${icsEscape(org.time_zone)}`,
  ];
  if (isDemo(env)) {
    const series = [
      { name: 'Mentoring · Citrus Grove MS', location: 'Citrus Grove MS', start: '2026-07-08', time: '160000', end: '180000', rule: 'FREQ=WEEKLY;BYDAY=WE;UNTIL=20261216T235959Z' },
      { name: 'Mentoring · West Little River CC', location: 'West Little River CC', start: '2026-07-09', time: '163000', end: '183000', rule: 'FREQ=WEEKLY;BYDAY=TH;UNTIL=20261217T235959Z' },
      { name: 'Workshop (alternating sites)', location: 'Miami sites', start: '2026-07-07', time: '180000', end: '203000', rule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=TU;UNTIL=20261215T235959Z' },
    ];
    for (const s of series) {
      lines.push(
        'BEGIN:VEVENT',
        `UID:${s.start}-${s.time}@attendclear`,
        'DTSTAMP:20260923T120000Z',
        `DTSTART;TZID=America/New_York:${s.start.replace(/-/g, '')}T${s.time}`,
        `DTEND;TZID=America/New_York:${s.start.replace(/-/g, '')}T${s.end}`,
        `RRULE:${s.rule}`,
        `SUMMARY:${icsEscape(s.name)}`,
        `LOCATION:${icsEscape(s.location)}`,
        'END:VEVENT',
      );
    }
  } else {
    const privClause = includePrivate ? '' : ` AND ${notPrivateSessionSql('s')}`;
    const sessions = (await env.DB.prepare(`SELECT s.id, s.program, s.site, s.held_at, s.start_time, s.title FROM sessions s WHERE s.org_id=? AND s.status='confirmed'${privClause} ORDER BY s.held_at DESC LIMIT 60`).bind(orgId).all()).results as Row[];
    for (const s of sessions) {
      const d = String(s.held_at).replace(/-/g, '');
      const hhmm = String(s.start_time || '16:00').replace(':', '');
      const siteLabel = shortSite(env, s.site);
      lines.push(
        'BEGIN:VEVENT',
        `UID:org${orgId}-session-${s.id}@attendclear`,
        `DTSTAMP:${stamp}`,
        `DTSTART;TZID=${icsEscape(org.time_zone)}:${d}T${hhmm}00`,
        `SUMMARY:${icsEscape(`${programLabel(s.program)} · ${siteLabel}`)}`,
      );
      if (siteLabel) lines.push(`LOCATION:${icsEscape(siteLabel)}`);
      if (s.title) lines.push(`DESCRIPTION:${icsEscape(s.title)}`);
      lines.push('END:VEVENT');
    }
  }
  lines.push('END:VCALENDAR');
  return lines.map(icsFoldLine).join('\r\n') + '\r\n';
}

export async function action(env: Env, orgId: number, key: string, verb: string, includePrivate = false): Promise<{ message: string }> {
  const org = await getOrg(env, orgId);
  const now = nowISO(env, org.time_zone);
  const q = currentQuarter(todayISO(env, org.time_zone), org.fiscal_year_start_month);
  if (key === 'mailchimp' && verb === 'sync') {
    const a = await audience(env, orgId, includePrivate);
    const by = (l: string) => a.filter((x) => x.lang === l).length;
    const result = `${a.length} contacts · tags ES ${by('Spanish')}, HT ${by('Haitian Creole')}, EN ${by('English')}`;
    await env.DB.prepare(`UPDATE integrations SET last_sync_at=?, last_result=? WHERE org_id=? AND key='mailchimp'`).bind(now, result, orgId).run();
    return { message: `Audience synced (sandbox): ${result}. ${a.filter((x) => !x.email).length} families have no email and stay on WhatsApp only.` };
  }
  if (key === 'quickbooks' && verb === 'post') {
    const privClause = includePrivate ? '' : ` AND ${notPrivateHoursSql('h')}`;
    const h = await env.DB.prepare(`SELECT SUM(h.hours) h, COUNT(DISTINCT h.mentor_id) m FROM hours h WHERE h.org_id=?${privClause} AND h.superseded_by IS NULL AND h.held_on BETWEEN ? AND ?`).bind(orgId, q.start, q.end).first<Row>();
    const result = `Draft journal entry: ${Math.round((h?.h || 0) * 10) / 10} volunteer hours from ${h?.m ?? 0} volunteers, ${q.label}`;
    await env.DB.prepare(`UPDATE integrations SET last_sync_at=?, last_result=? WHERE org_id=? AND key='quickbooks'`).bind(now, result, orgId).run();
    return { message: `${result}. Prepared in the sandbox for your bookkeeper to value and post.` };
  }
  if (key === 'crm' && verb === 'push') {
    await env.DB.prepare(`UPDATE integrations SET status='connected', last_sync_at=?, last_result=? WHERE org_id=? AND key='crm'`).bind(now, `${q.label} outcomes shared with development`, orgId).run();
    return { message: `Shared the ${q.label} outcome numbers and the report link with the development team (sandbox).` };
  }
  throw new HttpError(404, 'no_action', 'That action does not exist.');
}
