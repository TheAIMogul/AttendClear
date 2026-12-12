// Organization settings, programs, and sites management (strictly org-scoped).
import type { OrgSettingsResponse, ProgramItem, Role, SiteItem, UpdateOrgSettingsRequest } from '../../shared/types';
import type { AuthContext } from './auth';
import { type Env, HttpError, isDemo, nowISO } from './util';

export interface OrgSettings {
  id: number;
  slug: string;
  name: string;
  time_zone: string;
  fiscal_year_start_month: number;
  office_phone: string;
  setup_completed_at: string | null;
}

export function slugifyName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'program';
}

function assertValidTimeZone(tz: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
  } catch {
    throw new HttpError(400, 'invalid_timezone', 'Choose a valid time zone.');
  }
}

export async function getOrg(env: Env, orgId: number): Promise<OrgSettings> {
  const row = await env.DB.prepare(
    `SELECT id, slug, name, time_zone, fiscal_year_start_month, office_phone, setup_completed_at
     FROM organizations WHERE id = ?`,
  ).bind(orgId).first<{
    id: number;
    slug: string;
    name: string;
    time_zone: string | null;
    fiscal_year_start_month: number | null;
    office_phone: string | null;
    setup_completed_at: string | null;
  }>();

  if (row) {
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      time_zone: row.time_zone || 'America/New_York',
      fiscal_year_start_month: row.fiscal_year_start_month && row.fiscal_year_start_month >= 1 && row.fiscal_year_start_month <= 12
        ? row.fiscal_year_start_month
        : 7,
      office_phone: row.office_phone || '',
      setup_completed_at: row.setup_completed_at ?? null,
    };
  }

  if (isDemo(env)) {
    return {
      id: orgId,
      slug: 'demo-tidepath',
      name: env.ORG_NAME,
      time_zone: 'America/New_York',
      fiscal_year_start_month: 7,
      office_phone: env.OFFICE_PHONE || '',
      setup_completed_at: '2026-07-01T00:00:00',
    };
  }

  throw new HttpError(404, 'no_org', 'Organization not found.');
}

export async function listPrograms(env: Env, orgId: number, includePrivate = true): Promise<ProgramItem[]> {
  const rows = (await env.DB.prepare(
    `SELECT id, slug, name, is_private, archived_at, created_at
     FROM programs WHERE org_id = ?${includePrivate ? '' : ' AND is_private = 0'}
     ORDER BY (archived_at IS NOT NULL) ASC, id ASC`,
  ).bind(orgId).all()).results as {
    id: number;
    slug: string;
    name: string;
    is_private: number;
    archived_at: string | null;
    created_at: string;
  }[];
  return rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    name: r.name,
    is_private: !!r.is_private,
    archived_at: r.archived_at ?? null,
    created_at: r.created_at,
  }));
}

export async function listSites(env: Env, orgId: number): Promise<SiteItem[]> {
  const rows = (await env.DB.prepare(
    `SELECT id, name, short_name, archived_at, created_at
     FROM sites WHERE org_id = ?
     ORDER BY (archived_at IS NOT NULL) ASC, id ASC`,
  ).bind(orgId).all()).results as unknown as SiteItem[];
  return rows;
}

export async function getOrgSettingsResponse(env: Env, orgId: number, role: Role, includePrivate = role === 'owner'): Promise<OrgSettingsResponse> {
  const org = await getOrg(env, orgId);
  const [programs, sites] = await Promise.all([listPrograms(env, orgId, includePrivate), listSites(env, orgId)]);
  return {
    org: {
      id: org.id,
      slug: org.slug,
      name: org.name,
      time_zone: org.time_zone,
      fiscal_year_start_month: org.fiscal_year_start_month,
      office_phone: org.office_phone || null,
      setup_completed_at: org.setup_completed_at,
    },
    role,
    programs,
    sites,
  };
}

export async function updateOrgSettings(env: Env, auth: AuthContext, body: UpdateOrgSettingsRequest): Promise<OrgSettingsResponse> {
  if (auth.role !== 'owner') {
    throw new HttpError(403, 'forbidden', 'Only organization owners can update settings.');
  }
  const current = await getOrg(env, auth.orgId);
  const sets: string[] = [];
  const binds: unknown[] = [];

  if (body.name !== undefined) {
    const name = String(body.name).trim().slice(0, 120);
    if (!name) throw new HttpError(400, 'invalid_name', 'Enter an organization name.');
    sets.push('name = ?');
    binds.push(name);
  }
  if (body.time_zone !== undefined) {
    const tz = String(body.time_zone).trim();
    assertValidTimeZone(tz);
    sets.push('time_zone = ?');
    binds.push(tz);
  }
  if (body.fiscal_year_start_month !== undefined) {
    const m = Number(body.fiscal_year_start_month);
    if (!Number.isInteger(m) || m < 1 || m > 12) {
      throw new HttpError(400, 'invalid_fy_month', 'Fiscal year start month must be between 1 and 12.');
    }
    sets.push('fiscal_year_start_month = ?');
    binds.push(m);
  }
  if (body.office_phone !== undefined) {
    const phone = body.office_phone === null ? null : String(body.office_phone).trim().slice(0, 40) || null;
    sets.push('office_phone = ?');
    binds.push(phone);
  }
  if (body.complete_setup === true && !current.setup_completed_at) {
    sets.push('setup_completed_at = ?');
    binds.push(nowISO(env, body.time_zone?.trim() || current.time_zone));
  }

  if (sets.length) {
    await env.DB.prepare(`UPDATE organizations SET ${sets.join(', ')} WHERE id = ?`).bind(...binds, auth.orgId).run();
  }
  return getOrgSettingsResponse(env, auth.orgId, auth.role);
}

export async function ensureProgram(env: Env, orgId: number, nameOrSlug: string): Promise<ProgramItem> {
  const clean = nameOrSlug.trim().slice(0, 80);
  const slug = slugifyName(clean);
  const existing = await env.DB.prepare(
    `SELECT id, slug, name, is_private, archived_at, created_at
     FROM programs WHERE org_id = ? AND (slug = ? OR lower(name) = lower(?)) LIMIT 1`,
  ).bind(orgId, slug, clean).first<{
    id: number; slug: string; name: string; is_private: number; archived_at: string | null; created_at: string;
  }>();
  if (existing) {
    if (existing.archived_at) {
      await env.DB.prepare(`UPDATE programs SET archived_at = NULL WHERE id = ? AND org_id = ?`).bind(existing.id, orgId).run();
    }
    return { id: existing.id, slug: existing.slug, name: existing.name, is_private: !!existing.is_private, archived_at: null, created_at: existing.created_at };
  }
  let candidateSlug = slug;
  for (let i = 2; i <= 50; i++) {
    const clash = await env.DB.prepare(`SELECT 1 FROM programs WHERE org_id = ? AND slug = ?`).bind(orgId, candidateSlug).first();
    if (!clash) break;
    candidateSlug = `${slug}-${i}`;
  }
  const ins = await env.DB.prepare(
    `INSERT INTO programs (org_id, slug, name, is_private) VALUES (?, ?, ?, 0)`,
  ).bind(orgId, candidateSlug, clean).run();
  const row = await env.DB.prepare(`SELECT id, slug, name, is_private, archived_at, created_at FROM programs WHERE id = ?`).bind(ins.meta.last_row_id).first<{
    id: number; slug: string; name: string; is_private: number; archived_at: string | null; created_at: string;
  }>();
  return { id: row!.id, slug: row!.slug, name: row!.name, is_private: !!row!.is_private, archived_at: row!.archived_at, created_at: row!.created_at };
}

export async function createProgram(env: Env, auth: AuthContext, body: { name?: string; is_private?: boolean }): Promise<ProgramItem> {
  if (auth.role !== 'owner') {
    throw new HttpError(403, 'forbidden', 'Only organization owners can manage programs.');
  }
  const name = String(body.name || '').trim().slice(0, 80);
  if (!name) throw new HttpError(400, 'invalid_program', 'Enter a program name.');
  const slug = slugifyName(name);
  const existing = await env.DB.prepare(
    `SELECT id, slug, name, is_private, archived_at, created_at FROM programs WHERE org_id = ? AND (slug = ? OR lower(name) = lower(?)) LIMIT 1`,
  ).bind(auth.orgId, slug, name).first<{
    id: number; slug: string; name: string; is_private: number; archived_at: string | null; created_at: string;
  }>();
  if (existing && !existing.archived_at) {
    throw new HttpError(409, 'duplicate_program', 'A program with that name already exists.');
  }
  if (existing && existing.archived_at) {
    await env.DB.prepare(`UPDATE programs SET name = ?, is_private = ?, archived_at = NULL WHERE id = ? AND org_id = ?`)
      .bind(name, body.is_private ? 1 : 0, existing.id, auth.orgId)
      .run();
    return { id: existing.id, slug: existing.slug, name, is_private: !!body.is_private, archived_at: null, created_at: existing.created_at };
  }
  const ins = await env.DB.prepare(
    `INSERT INTO programs (org_id, slug, name, is_private) VALUES (?, ?, ?, ?)`,
  ).bind(auth.orgId, slug, name, body.is_private ? 1 : 0).run();
  const row = await env.DB.prepare(`SELECT id, slug, name, is_private, archived_at, created_at FROM programs WHERE id = ?`).bind(ins.meta.last_row_id).first<{
    id: number; slug: string; name: string; is_private: number; archived_at: string | null; created_at: string;
  }>();
  return { id: row!.id, slug: row!.slug, name: row!.name, is_private: !!row!.is_private, archived_at: row!.archived_at, created_at: row!.created_at };
}

export async function updateProgram(
  env: Env,
  auth: AuthContext,
  id: number,
  body: { name?: string; is_private?: boolean; archived?: boolean },
): Promise<ProgramItem> {
  if (auth.role !== 'owner') {
    throw new HttpError(403, 'forbidden', 'Only organization owners can manage programs.');
  }
  const existing = await env.DB.prepare(
    `SELECT id, slug, name, is_private, archived_at, created_at FROM programs WHERE id = ? AND org_id = ?`,
  ).bind(id, auth.orgId).first<{
    id: number; slug: string; name: string; is_private: number; archived_at: string | null; created_at: string;
  }>();
  if (!existing) throw new HttpError(404, 'no_program', 'That program does not exist.');

  const org = await getOrg(env, auth.orgId);
  const nextName = body.name !== undefined ? String(body.name).trim().slice(0, 80) : existing.name;
  if (!nextName) throw new HttpError(400, 'invalid_program', 'Enter a program name.');
  const nextPrivate = body.is_private !== undefined ? (body.is_private ? 1 : 0) : existing.is_private;
  const nextArchived = body.archived === true ? nowISO(env, org.time_zone) : body.archived === false ? null : existing.archived_at;

  await env.DB.prepare(
    `UPDATE programs SET name = ?, is_private = ?, archived_at = ? WHERE id = ? AND org_id = ?`,
  ).bind(nextName, nextPrivate, nextArchived, id, auth.orgId).run();

  if (nextName !== existing.name) {
    await env.DB.batch([
      env.DB.prepare(`UPDATE kids SET program = ? WHERE org_id = ? AND program_id = ?`).bind(nextName, auth.orgId, id),
      env.DB.prepare(`UPDATE sessions SET program = ? WHERE org_id = ? AND program_id = ?`).bind(nextName, auth.orgId, id),
    ]);
  }

  return { id: existing.id, slug: existing.slug, name: nextName, is_private: !!nextPrivate, archived_at: nextArchived, created_at: existing.created_at };
}

export async function ensureSite(env: Env, orgId: number, name: string): Promise<SiteItem> {
  const clean = name.trim().slice(0, 100);
  const existing = await env.DB.prepare(
    `SELECT id, name, short_name, archived_at, created_at
     FROM sites WHERE org_id = ? AND (lower(name) = lower(?) OR lower(COALESCE(short_name,'')) = lower(?)) LIMIT 1`,
  ).bind(orgId, clean, clean).first<SiteItem>();
  if (existing) {
    if (existing.archived_at) {
      await env.DB.prepare(`UPDATE sites SET archived_at = NULL WHERE id = ? AND org_id = ?`).bind(existing.id, orgId).run();
    }
    return { ...existing, archived_at: null };
  }
  const ins = await env.DB.prepare(`INSERT INTO sites (org_id, name, short_name) VALUES (?, ?, NULL)`).bind(orgId, clean).run();
  return (await env.DB.prepare(`SELECT id, name, short_name, archived_at, created_at FROM sites WHERE id = ?`).bind(ins.meta.last_row_id).first<SiteItem>())!;
}

export async function createSite(env: Env, auth: AuthContext, body: { name?: string; short_name?: string }): Promise<SiteItem> {
  if (auth.role !== 'owner') {
    throw new HttpError(403, 'forbidden', 'Only organization owners can manage sites.');
  }
  const name = String(body.name || '').trim().slice(0, 100);
  if (!name) throw new HttpError(400, 'invalid_site', 'Enter a site name.');
  const shortName = body.short_name ? String(body.short_name).trim().slice(0, 60) || null : null;
  const existing = await env.DB.prepare(
    `SELECT id, name, short_name, archived_at, created_at FROM sites WHERE org_id = ? AND lower(name) = lower(?) LIMIT 1`,
  ).bind(auth.orgId, name).first<SiteItem>();
  if (existing && !existing.archived_at) {
    throw new HttpError(409, 'duplicate_site', 'A site with that name already exists.');
  }
  if (existing && existing.archived_at) {
    await env.DB.prepare(`UPDATE sites SET name = ?, short_name = ?, archived_at = NULL WHERE id = ? AND org_id = ?`)
      .bind(name, shortName, existing.id, auth.orgId)
      .run();
    return { ...existing, name, short_name: shortName, archived_at: null };
  }
  const ins = await env.DB.prepare(`INSERT INTO sites (org_id, name, short_name) VALUES (?, ?, ?)`).bind(auth.orgId, name, shortName).run();
  return (await env.DB.prepare(`SELECT id, name, short_name, archived_at, created_at FROM sites WHERE id = ?`).bind(ins.meta.last_row_id).first<SiteItem>())!;
}

export async function updateSite(
  env: Env,
  auth: AuthContext,
  id: number,
  body: { name?: string; short_name?: string | null; archived?: boolean },
): Promise<SiteItem> {
  if (auth.role !== 'owner') {
    throw new HttpError(403, 'forbidden', 'Only organization owners can manage sites.');
  }
  const existing = await env.DB.prepare(
    `SELECT id, name, short_name, archived_at, created_at FROM sites WHERE id = ? AND org_id = ?`,
  ).bind(id, auth.orgId).first<SiteItem>();
  if (!existing) throw new HttpError(404, 'no_site', 'That site does not exist.');

  const org = await getOrg(env, auth.orgId);
  const nextName = body.name !== undefined ? String(body.name).trim().slice(0, 100) : existing.name;
  if (!nextName) throw new HttpError(400, 'invalid_site', 'Enter a site name.');
  const nextShort = body.short_name !== undefined ? (body.short_name === null ? null : String(body.short_name).trim().slice(0, 60) || null) : existing.short_name;
  const nextArchived = body.archived === true ? nowISO(env, org.time_zone) : body.archived === false ? null : existing.archived_at;

  await env.DB.prepare(
    `UPDATE sites SET name = ?, short_name = ?, archived_at = ? WHERE id = ? AND org_id = ?`,
  ).bind(nextName, nextShort, nextArchived, id, auth.orgId).run();

  if (nextName !== existing.name) {
    await env.DB.batch([
      env.DB.prepare(`UPDATE kids SET site = ? WHERE org_id = ? AND site_id = ?`).bind(nextName, auth.orgId, id),
      env.DB.prepare(`UPDATE sessions SET site = ? WHERE org_id = ? AND site_id = ?`).bind(nextName, auth.orgId, id),
    ]);
  }

  return { ...existing, name: nextName, short_name: nextShort, archived_at: nextArchived };
}
