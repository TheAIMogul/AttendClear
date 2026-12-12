// Dynamic fiscal quarter and custom date range resolution based on each organization's fiscal_year_start_month.
import type { OrgSettings } from './org';
import { type Env, HttpError, todayISO } from './util';

export interface ReportPeriod {
  key: string;
  label: string;
  start: string;
  end: string;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const QUARTER_KEY_RE = /^FY(\d{2})Q([1-4])$/i;

function fmtUTC(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function isValidIsoDate(s: string): boolean {
  if (!ISO_DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function quarterBounds(fy: number, q: 1 | 2 | 3 | 4, fyStartMonth: number): ReportPeriod {
  const startMonth = Math.min(12, Math.max(1, fyStartMonth));
  const fyStartYear = startMonth === 1 ? fy : fy - 1;
  const m0 = (startMonth - 1) + (q - 1) * 3;
  const start = fmtUTC(new Date(Date.UTC(fyStartYear, m0, 1)));
  const end = fmtUTC(new Date(Date.UTC(fyStartYear, m0 + 3, 0)));
  const yy = String(fy % 100).padStart(2, '0');
  return { key: `FY${yy}Q${q}`, label: `Q${q} FY${fy}`, start, end };
}

export function fiscalQuarterForDate(isoDate: string, fyStartMonth: number): { fy: number; q: 1 | 2 | 3 | 4 } {
  const startMonth = Math.min(12, Math.max(1, fyStartMonth));
  const [year, month] = isoDate.slice(0, 10).split('-').map(Number);
  const fy = startMonth === 1 ? year : (month >= startMonth ? year + 1 : year);
  const offset = (month - startMonth + 12) % 12;
  const q = (Math.floor(offset / 3) + 1) as 1 | 2 | 3 | 4;
  return { fy, q };
}

export function currentQuarter(todayIso: string, fyStartMonth: number): ReportPeriod {
  const { fy, q } = fiscalQuarterForDate(todayIso, fyStartMonth);
  return quarterBounds(fy, q, fyStartMonth);
}

export function availableQuarters(todayIso: string, fyStartMonth: number, count = 4): ReportPeriod[] {
  let { fy, q } = fiscalQuarterForDate(todayIso, fyStartMonth);
  const out: ReportPeriod[] = [];
  for (let i = 0; i < count; i++) {
    out.push(quarterBounds(fy, q, fyStartMonth));
    if (q === 1) {
      fy -= 1;
      q = 4;
    } else {
      q = (q - 1) as 1 | 2 | 3 | 4;
    }
  }
  return out;
}

export function resolveReportPeriod(
  env: Env,
  org: OrgSettings,
  query: { quarter?: string | null; start?: string | null; end?: string | null } = {},
): ReportPeriod {
  const start = query.start?.trim() || '';
  const end = query.end?.trim() || '';
  if (start || end) {
    if (!isValidIsoDate(start) || !isValidIsoDate(end) || start > end) {
      throw new HttpError(400, 'invalid_period', 'Choose a valid start and end date.');
    }
    return { key: 'custom', label: `${start} to ${end}`, start, end };
  }

  const qRaw = query.quarter?.trim() || '';
  if (qRaw && qRaw.toLowerCase() !== 'custom') {
    const m = qRaw.match(QUARTER_KEY_RE);
    if (!m) throw new HttpError(400, 'invalid_quarter', 'Quarter must be formatted like FY27Q1.');
    const fy = 2000 + Number(m[1]);
    const q = Number(m[2]) as 1 | 2 | 3 | 4;
    return quarterBounds(fy, q, org.fiscal_year_start_month);
  }

  return currentQuarter(todayISO(env, org.time_zone), org.fiscal_year_start_month);
}
