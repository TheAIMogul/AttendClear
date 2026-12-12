// M7: Nightly per-organization R2 JSON backups with SHA-256 checksum verification and FK-safe restore.
import type { OrgBackupItem, OrgBackupResponse } from '../../shared/types';
import { getOrg } from './org';
import { type Env, HttpError, sha256Hex } from './util';

type Row = Record<string, any>;

export interface OrgBackupPayload {
  version: 1;
  exported_at: string;
  org_id: number;
  org: {
    slug: string;
    name: string;
    time_zone: string;
    fiscal_year_start_month: number;
    office_phone: string | null;
    setup_completed_at: string | null;
  };
  counts: Record<string, number>;
  sha256: string;
  tables: {
    programs: Row[];
    sites: Row[];
    families: Row[];
    kids: Row[];
    kid_status_history: Row[];
    mentors: Row[];
    matches: Row[];
    printed_sheets: Row[];
    sessions: Row[];
    attendance: Row[];
    aliases: Row[];
    signups: Row[];
    hours: Row[];
    followups: Row[];
    contacts: Row[];
    messages: Row[];
    message_events: Row[];
    report_snapshots: Row[];
    integrations: Row[];
    activity: Row[];
  };
}

const TABLE_NAMES: (keyof OrgBackupPayload['tables'])[] = [
  'programs',
  'sites',
  'families',
  'kids',
  'kid_status_history',
  'mentors',
  'matches',
  'printed_sheets',
  'sessions',
  'attendance',
  'aliases',
  'signups',
  'hours',
  'followups',
  'contacts',
  'messages',
  'message_events',
  'report_snapshots',
  'integrations',
  'activity',
];

async function canonicalHash(tables: OrgBackupPayload['tables']): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(tables));
  return sha256Hex(bytes.buffer as ArrayBuffer);
}

export async function exportOrgBackup(env: Env, orgId: number): Promise<OrgBackupResponse> {
  const org = await getOrg(env, orgId);
  const tables = {} as OrgBackupPayload['tables'];
  const counts: Record<string, number> = {};

  for (const t of TABLE_NAMES) {
    const orderCol = t === 'integrations' ? 'key' : 'id';
    const rows = (await env.DB.prepare(`SELECT * FROM ${t} WHERE org_id = ? ORDER BY ${orderCol} ASC`).bind(orgId).all()).results as Row[];
    tables[t] = rows;
    counts[t] = rows.length;
  }

  const exportedAt = new Date().toISOString();
  const sha256 = await canonicalHash(tables);
  const payload: OrgBackupPayload = {
    version: 1,
    exported_at: exportedAt,
    org_id: orgId,
    org: {
      slug: org.slug,
      name: org.name,
      time_zone: org.time_zone,
      fiscal_year_start_month: org.fiscal_year_start_month,
      office_phone: org.office_phone || null,
      setup_completed_at: org.setup_completed_at,
    },
    counts,
    sha256,
    tables,
  };

  const utcDate = exportedAt.slice(0, 10);
  const key = `backups/org/${orgId}/${utcDate}.json`;
  await env.PHOTOS.put(key, JSON.stringify(payload), {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: { orgId: String(orgId), sha256, exportedAt },
  });

  return { key, sha256, counts, exported_at: exportedAt };
}

export async function listOrgBackups(env: Env, orgId: number): Promise<OrgBackupItem[]> {
  const prefix = `backups/org/${orgId}/`;
  const listed = await env.PHOTOS.list({ prefix, limit: 60 });
  return listed.objects
    .map((o) => ({
      key: o.key,
      uploaded: o.uploaded.toISOString(),
      size: o.size,
    }))
    .sort((a, b) => b.key.localeCompare(a.key));
}

export async function runNightlyBackups(env: Env): Promise<{ orgs: number }> {
  const orgs = (await env.DB.prepare(`SELECT id FROM organizations ORDER BY id ASC`).all()).results as { id: number }[];
  for (const o of orgs) {
    try {
      await exportOrgBackup(env, o.id);
    } catch (err) {
      console.error(`nightly backup failed for org ${o.id}`, err);
    }
  }
  return { orgs: orgs.length };
}

/** Verifies SHA-256 checksum and restores all backed-up tables into targetOrgId with FK-safe ID remapping. */
export async function restoreOrgBackup(
  env: Env,
  targetOrgId: number,
  payload: OrgBackupPayload,
): Promise<{ restored: Record<string, number> }> {
  if (!payload || payload.version !== 1 || !payload.tables) {
    throw new HttpError(400, 'invalid_backup', 'Backup file format is not supported.');
  }
  const actualHash = await canonicalHash(payload.tables);
  if (actualHash !== payload.sha256) {
    throw new HttpError(400, 'checksum_mismatch', 'Backup checksum verification failed.');
  }

  const targetOrg = await env.DB.prepare(`SELECT id FROM organizations WHERE id = ?`).bind(targetOrgId).first();
  if (!targetOrg) throw new HttpError(404, 'no_org', 'Target organization does not exist.');

  // Validate every restored session photo_key stays strictly inside the target org prefix (no cross-org R2 references).
  const expectedPhotoPrefix = `org/${targetOrgId}/`;
  for (const r of payload.tables.sessions || []) {
    if (r.photo_key != null && String(r.photo_key) !== '') {
      const pk = String(r.photo_key);
      if (!pk.startsWith(expectedPhotoPrefix) || pk.includes('..') || pk.includes('\\')) {
        throw new HttpError(400, 'invalid_photo_key', 'Backup contains a photo_key outside the target organization.');
      }
    }
    if (typeof r.photo_url === 'string' && r.photo_url.startsWith('/api/photos/')) {
      const urlKey = r.photo_url.slice('/api/photos/'.length);
      if (!urlKey.startsWith(expectedPhotoPrefix) || urlKey.includes('..') || urlKey.includes('\\')) {
        throw new HttpError(400, 'invalid_photo_key', 'Backup contains a photo_url outside the target organization.');
      }
    }
  }

  const programMap = new Map<number, number>();
  const siteMap = new Map<number, number>();
  const familyMap = new Map<number, number>();
  const kidMap = new Map<number, number>();
  const mentorMap = new Map<number, number>();
  const printedSheetMap = new Map<number, number>();
  const sessionMap = new Map<number, number>();
  const followupMap = new Map<number, number>();
  const messageMap = new Map<number, number>();
  const restored: Record<string, number> = {};
  const nonce = crypto.randomUUID().slice(0, 8);
  const mapOpt = (m: Map<number, number>, id: number | null | undefined) => (id != null ? (m.get(id) ?? null) : null);

  for (const r of payload.tables.programs) {
    const existing = await env.DB.prepare(`SELECT id FROM programs WHERE org_id = ? AND slug = ?`)
      .bind(targetOrgId, r.slug).first<{ id: number }>();
    if (existing) {
      programMap.set(r.id, existing.id);
    } else {
      const ins = await env.DB.prepare(
        `INSERT INTO programs (org_id, slug, name, is_private, archived_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(targetOrgId, r.slug, r.name, r.is_private ?? 0, r.archived_at ?? null, r.created_at).run();
      programMap.set(r.id, Number(ins.meta.last_row_id));
    }
  }
  restored.programs = payload.tables.programs.length;

  for (const r of payload.tables.sites) {
    const existing = await env.DB.prepare(`SELECT id FROM sites WHERE org_id = ? AND name = ?`)
      .bind(targetOrgId, r.name).first<{ id: number }>();
    if (existing) {
      siteMap.set(r.id, existing.id);
    } else {
      const ins = await env.DB.prepare(
        `INSERT INTO sites (org_id, name, short_name, archived_at, created_at) VALUES (?, ?, ?, ?, ?)`,
      ).bind(targetOrgId, r.name, r.short_name ?? null, r.archived_at ?? null, r.created_at).run();
      siteMap.set(r.id, Number(ins.meta.last_row_id));
    }
  }
  restored.sites = payload.tables.sites.length;

  for (const r of payload.tables.families) {
    const unsubToken = r.unsubscribe_token ? `${r.unsubscribe_token}-r${targetOrgId}-${nonce}` : null;
    const ins = await env.DB.prepare(
      `INSERT INTO families (org_id, household_name, primary_contact_name, relationship, phone, email, language, address, neighborhood, created_from, created_at, email_consent_at, email_consent_method, email_consent_by, email_unsubscribed_at, unsubscribe_token)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      targetOrgId, r.household_name, r.primary_contact_name, r.relationship, r.phone, r.email, r.language,
      r.address, r.neighborhood, r.created_from, r.created_at,
      r.email_consent_at ?? null, r.email_consent_method ?? null, r.email_consent_by ?? null, r.email_unsubscribed_at ?? null, unsubToken,
    ).run();
    familyMap.set(r.id, Number(ins.meta.last_row_id));
  }
  restored.families = payload.tables.families.length;

  for (const r of payload.tables.kids) {
    const ins = await env.DB.prepare(
      `INSERT INTO kids (org_id, family_id, first_name, last_name, preferred_name, dob, school, grade, program, program_id, site, site_id, enrolled_at, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      targetOrgId, mapOpt(familyMap, r.family_id), r.first_name, r.last_name, r.preferred_name, r.dob, r.school, r.grade,
      r.program, mapOpt(programMap, r.program_id), r.site, mapOpt(siteMap, r.site_id), r.enrolled_at, r.status, r.created_at,
    ).run();
    kidMap.set(r.id, Number(ins.meta.last_row_id));
  }
  restored.kids = payload.tables.kids.length;

  for (const r of payload.tables.kid_status_history) {
    const kidId = mapOpt(kidMap, r.kid_id);
    if (!kidId) continue;
    await env.DB.prepare(
      `INSERT INTO kid_status_history (org_id, kid_id, from_status, to_status, from_school, to_school, changed_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(targetOrgId, kidId, r.from_status, r.to_status, r.from_school, r.to_school, r.changed_at, r.note).run();
  }
  restored.kid_status_history = payload.tables.kid_status_history.length;

  for (const r of payload.tables.mentors) {
    const ins = await env.DB.prepare(
      `INSERT INTO mentors (org_id, full_name, phone, email, is_volunteer, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(targetOrgId, r.full_name, r.phone, r.email, r.is_volunteer ?? 1, r.created_at).run();
    mentorMap.set(r.id, Number(ins.meta.last_row_id));
  }
  restored.mentors = payload.tables.mentors.length;

  for (const r of payload.tables.matches) {
    const kidId = mapOpt(kidMap, r.kid_id);
    const mentorId = mapOpt(mentorMap, r.mentor_id);
    if (!kidId || !mentorId) continue;
    await env.DB.prepare(
      `INSERT INTO matches (org_id, kid_id, mentor_id, started_at, ended_at) VALUES (?, ?, ?, ?, ?)`,
    ).bind(targetOrgId, kidId, mentorId, r.started_at, r.ended_at).run();
  }
  restored.matches = payload.tables.matches.length;

  for (const r of payload.tables.printed_sheets) {
    const code = `${r.code}-R${targetOrgId}-${nonce}`;
    const ins = await env.DB.prepare(
      `INSERT INTO printed_sheets (org_id, code, program_id, program, site_id, site, held_at, facilitator_name, roster_json, blank_rows, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      targetOrgId, code, mapOpt(programMap, r.program_id), r.program, mapOpt(siteMap, r.site_id), r.site,
      r.held_at, r.facilitator_name, r.roster_json, r.blank_rows, r.created_by, r.created_at,
    ).run();
    printedSheetMap.set(r.id, Number(ins.meta.last_row_id));
  }
  restored.printed_sheets = payload.tables.printed_sheets.length;

  for (const r of payload.tables.sessions) {
    let photoSha: string | null = r.photo_sha256 ?? null;
    if (photoSha) {
      const clash = await env.DB.prepare(`SELECT 1 FROM sessions WHERE org_id = ? AND photo_sha256 = ?`).bind(targetOrgId, photoSha).first();
      if (clash) photoSha = null;
    }
    const ins = await env.DB.prepare(
      `INSERT INTO sessions (org_id, program, program_id, site, site_id, held_at, start_time, facilitator_mentor_id, source, photo_key, photo_url, photo_sha256, header_confidence, read_json, read_source, status, captured_by, captured_at, printed_sheet_id, qr_payload, workflow_id, workflow_status, workflow_error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      targetOrgId, r.program, mapOpt(programMap, r.program_id), r.site, mapOpt(siteMap, r.site_id), r.held_at, r.start_time,
      mapOpt(mentorMap, r.facilitator_mentor_id), r.source, r.photo_key, r.photo_url, photoSha, r.header_confidence,
      r.read_json, r.read_source, r.status, r.captured_by, r.captured_at, mapOpt(printedSheetMap, r.printed_sheet_id),
      r.qr_payload, r.workflow_id, r.workflow_status, r.workflow_error, r.created_at,
    ).run();
    sessionMap.set(r.id, Number(ins.meta.last_row_id));
  }
  restored.sessions = payload.tables.sessions.length;

  for (const r of payload.tables.attendance) {
    const sessionId = mapOpt(sessionMap, r.session_id);
    if (!sessionId) continue;
    await env.DB.prepare(
      `INSERT INTO attendance (org_id, session_id, kid_id, raw_text, mark, row_index, bbox, match_probability, match_method, confirmed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      targetOrgId, sessionId, mapOpt(kidMap, r.kid_id), r.raw_text, r.mark, r.row_index, r.bbox,
      r.match_probability, r.match_method, r.confirmed_at, r.created_at,
    ).run();
  }
  restored.attendance = payload.tables.attendance.length;

  for (const r of payload.tables.aliases) {
    const mappedId = r.entity === 'kid' ? mapOpt(kidMap, r.entity_id) : r.entity === 'family' ? mapOpt(familyMap, r.entity_id) : mapOpt(mentorMap, r.entity_id);
    if (!mappedId) continue;
    await env.DB.prepare(
      `INSERT OR IGNORE INTO aliases (org_id, entity, entity_id, raw_text, normalized, source, source_ref, probability, first_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(targetOrgId, r.entity, mappedId, r.raw_text, r.normalized, r.source, r.source_ref, r.probability, r.first_seen_at).run();
  }
  restored.aliases = payload.tables.aliases.length;

  for (const r of payload.tables.signups) {
    await env.DB.prepare(
      `INSERT INTO signups (org_id, source, raw_json, received_at, family_id, kid_id, resolve_probability, resolved_by, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(targetOrgId, r.source, r.raw_json, r.received_at, mapOpt(familyMap, r.family_id), mapOpt(kidMap, r.kid_id), r.resolve_probability, r.resolved_by, r.status).run();
  }
  restored.signups = payload.tables.signups.length;

  for (const r of payload.tables.hours) {
    const mentorId = mapOpt(mentorMap, r.mentor_id);
    if (!mentorId) continue;
    await env.DB.prepare(
      `INSERT INTO hours (org_id, mentor_id, session_id, held_on, site, program, hours, reported_at, source, raw_text, dedupe_key, superseded_by, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(targetOrgId, mentorId, mapOpt(sessionMap, r.session_id), r.held_on, r.site, r.program, r.hours, r.reported_at, r.source, r.raw_text, r.dedupe_key, r.superseded_by, r.note).run();
  }
  restored.hours = payload.tables.hours.length;

  for (const r of payload.tables.followups) {
    const kidId = mapOpt(kidMap, r.kid_id);
    if (!kidId) continue;
    const ins = await env.DB.prepare(
      `INSERT INTO followups (org_id, kid_id, family_id, reason_json, severity, severity_score, severity_confidence, needs_review, language, draft_text, draft_translation, facts_json, status, first_miss_at, created_at, updated_at, sent_at, replied_at, closed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      targetOrgId, kidId, mapOpt(familyMap, r.family_id), r.reason_json, r.severity, r.severity_score, r.severity_confidence,
      r.needs_review, r.language, r.draft_text, r.draft_translation, r.facts_json, r.status, r.first_miss_at,
      r.created_at, r.updated_at, r.sent_at, r.replied_at, r.closed_at,
    ).run();
    followupMap.set(r.id, Number(ins.meta.last_row_id));
  }
  restored.followups = payload.tables.followups.length;

  for (const r of payload.tables.contacts) {
    await env.DB.prepare(
      `INSERT INTO contacts (org_id, family_id, kid_id, followup_id, kind, body, happened_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(targetOrgId, mapOpt(familyMap, r.family_id), mapOpt(kidMap, r.kid_id), mapOpt(followupMap, r.followup_id), r.kind, r.body, r.happened_at).run();
  }
  restored.contacts = payload.tables.contacts.length;

  for (const r of payload.tables.messages) {
    const ins = await env.DB.prepare(
      `INSERT INTO messages (org_id, followup_id, family_id, channel, direction, to_number, to_email, subject, reply_token, body, provider, provider_message_id, status, error_code, error_message, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      targetOrgId, mapOpt(followupMap, r.followup_id), mapOpt(familyMap, r.family_id), r.channel, r.direction,
      r.to_number, r.to_email ?? null, r.subject ?? null, r.reply_token ?? null, r.body, r.provider,
      r.provider_message_id, r.status, r.error_code ?? null, r.error_message ?? null, r.created_at, r.updated_at,
    ).run();
    messageMap.set(r.id, Number(ins.meta.last_row_id));
  }
  restored.messages = payload.tables.messages.length;

  for (const r of payload.tables.message_events) {
    const messageId = mapOpt(messageMap, r.message_id);
    if (!messageId) continue;
    await env.DB.prepare(
      `INSERT INTO message_events (org_id, message_id, status, payload, at) VALUES (?, ?, ?, ?, ?)`,
    ).bind(targetOrgId, messageId, r.status, r.payload, r.at).run();
  }
  restored.message_events = payload.tables.message_events.length;

  for (const r of payload.tables.report_snapshots) {
    await env.DB.prepare(
      `INSERT INTO report_snapshots (org_id, quarter_label, period_start, period_end, json, built_at) VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(targetOrgId, r.quarter_label, r.period_start, r.period_end, r.json, r.built_at).run();
  }
  restored.report_snapshots = payload.tables.report_snapshots.length;

  for (const r of payload.tables.integrations) {
    await env.DB.prepare(
      `INSERT OR REPLACE INTO integrations (org_id, key, name, kind, status, mode, detail, last_sync_at, last_result) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(targetOrgId, r.key, r.name, r.kind, r.status, r.mode, r.detail, r.last_sync_at, r.last_result).run();
  }
  restored.integrations = payload.tables.integrations.length;

  for (const r of payload.tables.activity) {
    await env.DB.prepare(
      `INSERT INTO activity (org_id, kind, text, bold, link, at) VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(targetOrgId, r.kind, r.text, r.bold, r.link, r.at).run();
  }
  restored.activity = payload.tables.activity.length;

  return { restored };
}
