// Canonical private-program filtering backed by programs.is_private = 1 (scoped by org_id).
import type { AppMode, Env } from './util';

export interface PrivateProgramLookup {
  ids: Set<number>;
  names: Set<string>;
  isPrivate: (programId?: number | null, programName?: string | null) => boolean;
}

/**
 * Micah's confirmed policy (REVIEW 2 Item 6): ONLY product-mode organization owners can
 * view, print rosters, match sheets, edit, and export private programs.
 * Staff/non-owners in product mode and public demo users always get false.
 */
export function canSeePrivate(mode: AppMode, role?: string | null): boolean {
  return mode === 'product' && role === 'owner';
}

/** SQL predicate ensuring a `kids` row (or any table with org_id, program_id, program) is NOT in a private program. */
export function notPrivateKidSql(alias = 'k'): string {
  return `NOT EXISTS (SELECT 1 FROM programs _p WHERE _p.org_id = ${alias}.org_id AND _p.is_private = 1 AND (${alias}.program_id = _p.id OR lower(_p.slug) = lower(${alias}.program) OR lower(_p.name) = lower(${alias}.program)))`;
}

/** SQL predicate ensuring a `sessions` row (with org_id, program_id, program) is NOT in a private program. */
export function notPrivateSessionSql(alias = 's'): string {
  return `NOT EXISTS (SELECT 1 FROM programs _p WHERE _p.org_id = ${alias}.org_id AND _p.is_private = 1 AND (${alias}.program_id = _p.id OR lower(_p.slug) = lower(${alias}.program) OR lower(_p.name) = lower(${alias}.program)))`;
}

/** SQL predicate ensuring an `hours` row is NOT linked to a private program (via program name/slug or linked session). */
export function notPrivateHoursSql(alias = 'h'): string {
  return `NOT EXISTS (SELECT 1 FROM programs _p WHERE _p.org_id = ${alias}.org_id AND _p.is_private = 1 AND (lower(_p.slug) = lower(${alias}.program) OR lower(_p.name) = lower(${alias}.program))) AND (${alias}.session_id IS NULL OR NOT EXISTS (SELECT 1 FROM sessions _s JOIN programs _p ON _p.org_id = _s.org_id AND _p.is_private = 1 AND (_s.program_id = _p.id OR lower(_p.slug) = lower(_s.program) OR lower(_p.name) = lower(_s.program)) WHERE _s.id = ${alias}.session_id AND _s.org_id = ${alias}.org_id))`;
}

/** SQL predicate ensuring a family is NOT a private-only household (either has no kids yet, or has at least one non-private kid). */
export function notPrivateOnlyFamilySql(alias = 'f'): string {
  return `(NOT EXISTS (SELECT 1 FROM kids _k WHERE _k.org_id = ${alias}.org_id AND _k.family_id = ${alias}.id) OR EXISTS (SELECT 1 FROM kids _k WHERE _k.org_id = ${alias}.org_id AND _k.family_id = ${alias}.id AND ${notPrivateKidSql('_k')}))`;
}

/** Loads the set of private program IDs and normalized slugs/names for an organization. */
export async function privateProgramKeys(env: Env, orgId: number): Promise<PrivateProgramLookup> {
  const rows = (await env.DB.prepare(
    `SELECT id, slug, name FROM programs WHERE org_id = ? AND is_private = 1`,
  ).bind(orgId).all()).results as { id: number; slug: string; name: string }[];

  const ids = new Set<number>();
  const names = new Set<string>();
  for (const r of rows) {
    ids.add(r.id);
    if (r.slug) names.add(r.slug.trim().toLowerCase());
    if (r.name) names.add(r.name.trim().toLowerCase());
  }

  return {
    ids,
    names,
    isPrivate(programId?: number | null, programName?: string | null): boolean {
      if (programId != null && ids.has(programId)) return true;
      const clean = String(programName || '').trim().toLowerCase();
      return clean !== '' && names.has(clean);
    },
  };
}

/** Checks whether a given program ID or name/slug belongs to a private program in orgId. */
export async function isProgramPrivate(
  env: Env,
  orgId: number,
  programId?: number | null,
  programName?: string | null,
): Promise<boolean> {
  const clean = String(programName || '').trim().toLowerCase();
  const row = await env.DB.prepare(
    `SELECT 1 FROM programs
     WHERE org_id = ? AND is_private = 1
       AND ((? IS NOT NULL AND id = ?) OR (? != '' AND (lower(slug) = ? OR lower(name) = ?)))
     LIMIT 1`,
  ).bind(orgId, programId ?? null, programId ?? null, clean, clean, clean).first();
  return !!row;
}

/** Checks whether a session (or its linked printed sheet) belongs to a private program in orgId. */
export async function isSessionPrivate(env: Env, orgId: number, sessionId: number): Promise<boolean> {
  const s = await env.DB.prepare(
    `SELECT s.program_id, s.program, ps.program_id AS ps_program_id, ps.program AS ps_program
     FROM sessions s
     LEFT JOIN printed_sheets ps ON ps.id = s.printed_sheet_id AND ps.org_id = s.org_id
     WHERE s.id = ? AND s.org_id = ?`,
  ).bind(sessionId, orgId).first<{
    program_id: number | null;
    program: string | null;
    ps_program_id: number | null;
    ps_program: string | null;
  }>();
  if (!s) return false;
  if (await isProgramPrivate(env, orgId, s.program_id, s.program)) return true;
  if ((s.ps_program_id != null || s.ps_program) && await isProgramPrivate(env, orgId, s.ps_program_id, s.ps_program)) return true;
  return false;
}

/** Checks whether a kid belongs to a private program in orgId. */
export async function isKidPrivate(env: Env, orgId: number, kidId: number): Promise<boolean> {
  const k = await env.DB.prepare(
    `SELECT program_id, program FROM kids WHERE id = ? AND org_id = ?`,
  ).bind(kidId, orgId).first<{ program_id: number | null; program: string | null }>();
  if (!k) return false;
  return isProgramPrivate(env, orgId, k.program_id, k.program);
}

/** Checks whether a family has at least one kid and ALL of its kids are in private programs. */
export async function isFamilyPrivateOnly(env: Env, orgId: number, familyId: number): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN ${notPrivateKidSql('k')} THEN 1 ELSE 0 END) AS pub
     FROM kids k
     WHERE k.org_id = ? AND k.family_id = ?`,
  ).bind(orgId, familyId).first<{ total: number; pub: number | null }>();
  return (row?.total ?? 0) > 0 && (row?.pub ?? 0) === 0;
}

/** Checks whether a follow-up belongs to a private-program kid. */
export async function isFollowupPrivate(env: Env, orgId: number, followupId: number): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT k.program_id, k.program
     FROM followups fu
     JOIN kids k ON k.id = fu.kid_id AND k.org_id = fu.org_id
     WHERE fu.id = ? AND fu.org_id = ?`,
  ).bind(followupId, orgId).first<{ program_id: number | null; program: string | null }>();
  if (!row) return false;
  return isProgramPrivate(env, orgId, row.program_id, row.program);
}
