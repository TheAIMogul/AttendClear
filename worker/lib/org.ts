// Organization settings loader for multi-tenant runtime configuration.
import { type Env, HttpError, isDemo } from './util';

export interface OrgSettings {
  id: number;
  slug: string;
  name: string;
  time_zone: string;
  fiscal_year_start_month: number;
  office_phone: string;
}

export async function getOrg(env: Env, orgId: number): Promise<OrgSettings> {
  const row = await env.DB.prepare(
    `SELECT id, slug, name, time_zone, fiscal_year_start_month, office_phone
     FROM organizations WHERE id = ?`,
  ).bind(orgId).first<{
    id: number;
    slug: string;
    name: string;
    time_zone: string | null;
    fiscal_year_start_month: number | null;
    office_phone: string | null;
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
    };
  }

  throw new HttpError(404, 'no_org', 'Organization not found.');
}
