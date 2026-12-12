// Canonical private-program filtering backed by programs.is_private = 1 (scoped by org_id).
import type { Env } from './util';

export interface PrivateProgramLookup {
  ids: Set<number>;
  names: Set<string>;
  isPrivate: (programId?: number | null, programName?: string | null) => boolean;
}

/** SQL predicate ensuring a `kids` row (or any table with org_id, program_id, program) is NOT in a private program. */
export function notPrivateKidSql(alias = 'k'): string {
  return `NOT EXISTS (SELECT 1 FROM programs _p WHERE _p.org_id = ${alias}.org_id AND _p.is_private = 1 AND (${alias}.program_id = _p.id OR lower(_p.slug) = lower(${alias}.program) OR lower(_p.name) = lower(${alias}.program)))`;
}

/** SQL predicate ensuring a `sessions` row (with org_id, program_id, program) is NOT in a private program. */
export function notPrivateSessionSql(alias = 's'): string {
  return `NOT EXISTS (SELECT 1 FROM programs _p WHERE _p.org_id = ${alias}.org_id AND _p.is_private = 1 AND (${alias}.program_id = _p.id OR lower(_p.slug) = lower(${alias}.program) OR lower(_p.name) = lower(${alias}.program)))`;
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
