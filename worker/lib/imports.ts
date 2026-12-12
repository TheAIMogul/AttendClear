// M4 CSV roster import: RFC-4180 parser, automatic column matching, deterministic duplicate preview (zero AI calls),
// missing-email reporting, transactional commit with batch tracking, and 24-hour undo.
import type {
  ColumnMapping, ImportBatch, ImportCommitResponse, ImportField, ImportPreviewResponse, ImportPreviewRow, ImportUndoResponse, Lang,
} from '../../shared/types';
import { SUPPORTED_LANGUAGE_CODES } from '../../shared/languages';
import { ensureProgram, ensureSite, getOrg } from './org';
import { type Env, HttpError, nameScore, normalize, nowISO, todayISO } from './util';

type Row = Record<string, any>;

const MAX_ROWS = 500;
const UNDO_WINDOW_SEC = 86400; // 24 hours
const digits = (s: string | null | undefined) => String(s || '').replace(/\D/g, '').slice(-10);
const normEmail = (s: string | null | undefined) => String(s || '').trim().toLowerCase();

/** RFC-4180 CSV parser handling BOM, quoted fields, embedded commas, escaped quotes, and multiline values. */
export function parseCsv(input: string): { headers: string[]; rows: string[][] } {
  const text = String(input || '').replace(/^\uFEFF/, '');
  const records: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell.trim());
      cell = '';
      if (row.some((v) => v.length > 0)) records.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }
  row.push(cell.trim());
  if (row.some((v) => v.length > 0)) records.push(row);

  if (records.length < 2) {
    throw new HttpError(400, 'empty_csv', 'Attach a CSV file with a header row and at least one student row.');
  }
  const headers = records[0].map((h, idx) => h || `Column ${idx + 1}`);
  const rows = records.slice(1);
  if (rows.length > MAX_ROWS) {
    throw new HttpError(400, 'too_many_rows', `This file has ${rows.length} rows. Import up to ${MAX_ROWS} rows at a time.`);
  }
  return { headers, rows };
}

const FIELD_PATTERNS: Record<ImportField, RegExp[]> = {
  kid_first: [/^(kid|child|student|youth|participant)[ _-]*(first|fname|first[ _-]*name)$/, /^first[ _-]*name$/],
  kid_last: [/^(kid|child|student|youth|participant)[ _-]*(last|lname|last[ _-]*name|surname)$/, /^last[ _-]*name$/],
  kid_name: [/^(kid|child|student|youth|participant)([ _-]*(full[ _-]*)?name)?$/, /^full[ _-]*name$/, /^name$/],
  guardian_first: [/^(guardian|parent|mother|father|mom|dad|caregiver)[ _-]*(first|fname|first[ _-]*name)$/],
  guardian_last: [/^(guardian|parent|mother|father|mom|dad|caregiver)[ _-]*(last|lname|last[ _-]*name|surname)$/],
  guardian_name: [
    /^(parent[ _-]*guardian|guardian[ _-]*parent)([ _-]*name)?$/,
    /^(guardian|parent|caregiver|contact|primary[ _-]*contact|family[ _-]*contact|mother|father|mom|dad)([ _-]*(full[ _-]*)?name)?$/,
  ],
  guardian_email: [/^(guardian|parent|contact|family)?[ _-]*e?mail([ _-]*address)?$/, /email/],
  guardian_phone: [/^(guardian|parent|contact|family)?[ _-]*(phone|cell|mobile|tel|telephone)([ _-]*number)?$/, /phone|cell|mobile/],
  language: [/^(home[ _-]*|preferred[ _-]*|family[ _-]*)?(language|lang|idioma)$/],
  program: [/^(program|activity|track|group|class)([ _-]*name)?$/],
  site: [/^(site|location|center|campus|branch|place)([ _-]*(location|name))?$/],
  school: [/^(school)([ _-]*name)?$/],
  grade: [/^(grade|grade[ _-]*level|grd|gr|yr|year)$/],
};

export function guessMapping(headers: string[]): ColumnMapping {
  const mapping: ColumnMapping = {};
  const used = new Set<string>();
  const normHeaders = headers.map((h) => ({ raw: h, norm: normalize(h).replace(/ /g, '_') }));

  const assign = (field: ImportField) => {
    for (const re of FIELD_PATTERNS[field]) {
      const hit = normHeaders.find((h) => !used.has(h.raw) && re.test(h.norm));
      if (hit) {
        mapping[field] = hit.raw;
        used.add(hit.raw);
        return;
      }
    }
  };

  const order: ImportField[] = [
    'kid_first', 'kid_last', 'guardian_first', 'guardian_last',
    'guardian_email', 'guardian_phone', 'language', 'program', 'site', 'school', 'grade',
    'guardian_name', 'kid_name',
  ];
  for (const field of order) assign(field);
  return mapping;
}

function splitName(full: string): [string, string] {
  const s = full.trim();
  if (!s) return ['', ''];
  if (s.includes(',')) {
    const [last, first] = s.split(',').map((x) => x.trim());
    return [first || '', last || ''];
  }
  const parts = s.split(/\s+/);
  return [parts[0] || '', parts.slice(1).join(' ')];
}

function parseLanguage(raw: string): Lang {
  const n = normalize(raw);
  if (n === 'es' || n.startsWith('span') || n.startsWith('espa')) return 'es';
  if (n === 'ht' || n.startsWith('hait') || n.startsWith('krey') || n.startsWith('creol')) return 'ht';
  return SUPPORTED_LANGUAGE_CODES.has(n) ? (n as Lang) : 'en';
}

interface ParsedRow {
  row: number;
  kid_first: string;
  kid_last: string;
  guardian_first: string;
  guardian_last: string;
  guardian_email: string;
  guardian_phone: string;
  language: Lang;
  program: string;
  site: string;
  school: string;
  grade: string;
}

function extractRows(headers: string[], rawRows: string[][], mapping: ColumnMapping): ParsedRow[] {
  const indexMap = new Map<string, number>();
  headers.forEach((h, i) => indexMap.set(h, i));
  const val = (r: string[], field: ImportField): string => {
    const col = mapping[field];
    if (!col) return '';
    const idx = indexMap.get(col);
    return idx !== undefined ? (r[idx] ?? '').trim() : '';
  };

  return rawRows.map((r, i) => {
    let kf = val(r, 'kid_first');
    let kl = val(r, 'kid_last');
    if (!kf && !kl) {
      const [f, l] = splitName(val(r, 'kid_name'));
      kf = f; kl = l;
    } else if (kf && !kl && kf.includes(' ')) {
      const [f, l] = splitName(kf);
      kf = f; kl = l;
    }

    let gf = val(r, 'guardian_first');
    let gl = val(r, 'guardian_last');
    if (!gf && !gl) {
      const [f, l] = splitName(val(r, 'guardian_name'));
      gf = f; gl = l;
    } else if (gf && !gl && gf.includes(' ')) {
      const [f, l] = splitName(gf);
      gf = f; gl = l;
    }

    return {
      row: i + 2,
      kid_first: kf,
      kid_last: kl,
      guardian_first: gf,
      guardian_last: gl,
      guardian_email: val(r, 'guardian_email'),
      guardian_phone: val(r, 'guardian_phone'),
      language: parseLanguage(val(r, 'language')),
      program: val(r, 'program'),
      site: val(r, 'site'),
      school: val(r, 'school'),
      grade: val(r, 'grade'),
    };
  });
}

interface BatchFamilyRef {
  row: number;
  household: string;
  guardian: string;
  email: string;
  phoneDigits: string;
}

interface BatchKidRef {
  row: number;
  first: string;
  last: string;
  familyKey: string;
}

export async function previewImport(
  env: Env,
  orgId: number,
  body: { csv_text: string; filename?: string; mapping?: ColumnMapping },
): Promise<ImportPreviewResponse> {
  const { headers, rows: rawRows } = parseCsv(body.csv_text);
  const mapping: ColumnMapping = body.mapping && Object.keys(body.mapping).length > 0 ? body.mapping : guessMapping(headers);
  const parsed = extractRows(headers, rawRows, mapping);

  const existingFams = (await env.DB.prepare(
    `SELECT id, household_name, primary_contact_name, phone, email FROM families WHERE org_id = ?`,
  ).bind(orgId).all()).results as Row[];
  const existingKids = (await env.DB.prepare(
    `SELECT id, family_id, first_name, last_name, preferred_name FROM kids WHERE org_id = ?`,
  ).bind(orgId).all()).results as Row[];
  const aliasRows = (await env.DB.prepare(
    `SELECT entity, entity_id, raw_text FROM aliases WHERE org_id = ? AND entity IN ('kid','family')`,
  ).bind(orgId).all()).results as Row[];

  const famAliases = new Map<number, string[]>();
  const kidAliases = new Map<number, string[]>();
  for (const a of aliasRows) {
    const map = a.entity === 'family' ? famAliases : kidAliases;
    map.set(a.entity_id, [...(map.get(a.entity_id) || []), a.raw_text]);
  }

  const seenBatchFamilies: BatchFamilyRef[] = [];
  const seenBatchKids: BatchKidRef[] = [];
  const previewRows: ImportPreviewRow[] = [];

  let newFamilies = 0;
  let newKids = 0;
  let linkedFamilies = 0;
  let duplicates = 0;
  let invalid = 0;
  let missingEmailCount = 0;

  for (const r of parsed) {
    const kidFull = `${r.kid_first} ${r.kid_last}`.trim();
    const guardianFull = `${r.guardian_first} ${r.guardian_last}`.trim();
    const emailNorm = normEmail(r.guardian_email);
    const phoneDigits = digits(r.guardian_phone);
    const missingEmail = !emailNorm;

    if (!r.kid_first) {
      invalid++;
      previewRows.push({
        ...r,
        status: 'invalid',
        missing_email: missingEmail,
        matched_family_id: null,
        matched_family_name: null,
        matched_kid_id: null,
        matched_kid_name: null,
        note: 'Missing child first name.',
      });
      continue;
    }

    // 1) Match family in existing DB
    let matchedFamily: { id: number; name: string } | null = null;
    for (const f of existingFams) {
      const fEmail = normEmail(f.email);
      const fPhone = digits(f.phone);
      if (emailNorm && fEmail && emailNorm === fEmail) {
        matchedFamily = { id: f.id, name: f.household_name };
        break;
      }
      if (phoneDigits.length >= 7 && fPhone.length >= 7 && phoneDigits === fPhone) {
        matchedFamily = { id: f.id, name: f.household_name };
        break;
      }
      const conflictEmail = emailNorm && fEmail && emailNorm !== fEmail;
      const conflictPhone = phoneDigits.length >= 7 && fPhone.length >= 7 && phoneDigits !== fPhone;
      if (!conflictEmail && !conflictPhone && guardianFull) {
        const [ef, el] = splitName(f.primary_contact_name || '');
        const sc = nameScore(guardianFull, ef, el, famAliases.get(f.id) || []);
        if (sc >= 0.86) {
          matchedFamily = { id: f.id, name: f.household_name };
          break;
        }
      }
    }

    // 2) Match family against earlier rows in this same CSV
    let batchFamilyHit: BatchFamilyRef | null = null;
    if (!matchedFamily) {
      for (const bf of seenBatchFamilies) {
        if (emailNorm && bf.email && bf.email === emailNorm) {
          batchFamilyHit = bf;
          break;
        }
        if (phoneDigits.length >= 7 && bf.phoneDigits.length >= 7 && bf.phoneDigits === phoneDigits) {
          batchFamilyHit = bf;
          break;
        }
        const conflictEmail = emailNorm && bf.email && emailNorm !== bf.email;
        const conflictPhone = phoneDigits.length >= 7 && bf.phoneDigits.length >= 7 && phoneDigits !== bf.phoneDigits;
        if (!conflictEmail && !conflictPhone && guardianFull && bf.guardian) {
          const [bfF, bfL] = splitName(bf.guardian);
          if (nameScore(guardianFull, bfF, bfL) >= 0.88) {
            batchFamilyHit = bf;
            break;
          }
        }
      }
    }

    // 3) Match kid in existing DB (duplicate kid check)
    let matchedKid: { id: number; name: string; familyId: number } | null = null;
    for (const k of existingKids) {
      const firstCand = r.kid_first.length <= 4 && k.preferred_name ? k.preferred_name : k.first_name;
      const sc = nameScore(kidFull, firstCand, k.last_name, kidAliases.get(k.id) || []);
      const sameFam = matchedFamily && k.family_id === matchedFamily.id;
      if ((sameFam && sc >= 0.82) || sc >= 0.91) {
        matchedKid = { id: k.id, name: `${k.first_name} ${k.last_name}`, familyId: k.family_id };
        break;
      }
    }

    // 4) Match kid against earlier rows in this same CSV
    const familyKey = matchedFamily
      ? `db:${matchedFamily.id}`
      : batchFamilyHit
        ? `batch:${batchFamilyHit.row}`
        : `new:${r.row}`;

    let batchKidHit: BatchKidRef | null = null;
    if (!matchedKid) {
      for (const bk of seenBatchKids) {
        const sc = nameScore(kidFull, bk.first, bk.last);
        if ((bk.familyKey === familyKey && sc >= 0.82) || sc >= 0.91) {
          batchKidHit = bk;
          break;
        }
      }
    }

    if (matchedKid || batchKidHit) {
      duplicates++;
      previewRows.push({
        ...r,
        status: 'duplicate',
        missing_email: missingEmail,
        matched_family_id: matchedFamily?.id ?? null,
        matched_family_name: matchedFamily?.name ?? batchFamilyHit?.household ?? null,
        matched_kid_id: matchedKid?.id ?? null,
        matched_kid_name: matchedKid?.name ?? (batchKidHit ? `${batchKidHit.first} ${batchKidHit.last}`.trim() : null),
        note: matchedKid
          ? `Already enrolled as ${matchedKid.name}.`
          : `Duplicate of row ${batchKidHit!.row} in this file.`,
      });
      continue;
    }

    const household = r.kid_last || r.guardian_last || r.kid_first;
    seenBatchKids.push({ row: r.row, first: r.kid_first, last: r.kid_last, familyKey });
    if (!matchedFamily && !batchFamilyHit) {
      seenBatchFamilies.push({
        row: r.row,
        household,
        guardian: guardianFull,
        email: emailNorm,
        phoneDigits,
      });
      newFamilies++;
      if (missingEmail) missingEmailCount++;
    } else {
      linkedFamilies++;
      if (matchedFamily && missingEmail) {
        const dbFam = existingFams.find((f) => f.id === matchedFamily!.id);
        if (!normEmail(dbFam?.email)) missingEmailCount++;
      }
    }
    newKids++;

    previewRows.push({
      ...r,
      status: matchedFamily || batchFamilyHit ? 'linked' : 'new',
      missing_email: missingEmail,
      matched_family_id: matchedFamily?.id ?? null,
      matched_family_name: matchedFamily?.name ?? batchFamilyHit?.household ?? null,
      matched_kid_id: null,
      matched_kid_name: null,
      note: matchedFamily
        ? `Matches existing ${matchedFamily.name} family.`
        : batchFamilyHit
          ? `Same household as row ${batchFamilyHit.row}.`
          : missingEmail
            ? 'No guardian email provided.'
            : null,
    });
  }

  return {
    filename: body.filename?.trim() || 'roster.csv',
    headers,
    mapping,
    total_rows: parsed.length,
    counts: {
      new_families: newFamilies,
      new_kids: newKids,
      linked_families: linkedFamilies,
      duplicates,
      invalid,
    },
    missing_email_count: missingEmailCount,
    rows: previewRows,
  };
}

export async function commitImport(
  env: Env,
  orgId: number,
  userId: number | null,
  body: { csv_text: string; filename?: string; mapping: ColumnMapping; skip_rows?: number[] },
): Promise<ImportCommitResponse> {
  const org = await getOrg(env, orgId);
  const preview = await previewImport(env, orgId, body);
  const skipSet = new Set<number>(body.skip_rows || []);
  const now = nowISO(env, org.time_zone);
  const today = todayISO(env, org.time_zone);
  const undoExpiresAt = Math.floor(Date.now() / 1000) + UNDO_WINDOW_SEC;

  const batchIns = await env.DB.prepare(
    `INSERT INTO import_batches (org_id, created_by_user_id, filename, rows_total, created_at, undo_expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(orgId, userId, preview.filename, preview.total_rows, now, undoExpiresAt).run();
  const batchId = Number(batchIns.meta.last_row_id);

  // Pick a fallback default program for rows that omit program
  const existingPrograms = await env.DB.prepare(
    `SELECT id, name FROM programs WHERE org_id = ? AND archived_at IS NULL ORDER BY id ASC LIMIT 1`,
  ).bind(orgId).first<{ id: number; name: string }>();

  const createdFamiliesByEmail = new Map<string, number>();
  const createdFamiliesByPhone = new Map<string, number>();
  const createdFamiliesByGuardian = new Map<string, number>();

  const itemStmts: D1PreparedStatement[] = [];
  const track = (entity: 'family' | 'kid' | 'signup' | 'alias', entityId: number) => {
    itemStmts.push(
      env.DB.prepare(`INSERT INTO import_batch_items (org_id, batch_id, entity, entity_id) VALUES (?, ?, ?, ?)`)
        .bind(orgId, batchId, entity, entityId),
    );
  };

  let kidsCreated = 0;
  let familiesCreated = 0;
  let linkedCount = 0;
  let skippedCount = 0;
  let missingEmailCount = 0;

  for (const r of preview.rows) {
    if (r.status === 'invalid' || skipSet.has(r.row)) {
      skippedCount++;
      continue;
    }

    const emailNorm = normEmail(r.guardian_email);
    const phoneDigits = digits(r.guardian_phone);
    const guardianFull = `${r.guardian_first} ${r.guardian_last}`.trim();
    const guardianNorm = normalize(guardianFull);

    let familyId = r.matched_family_id;
    let isLinked = !!familyId;

    if (!familyId) {
      if (emailNorm && createdFamiliesByEmail.has(emailNorm)) {
        familyId = createdFamiliesByEmail.get(emailNorm)!;
        isLinked = true;
      } else if (phoneDigits.length >= 7 && createdFamiliesByPhone.has(phoneDigits)) {
        familyId = createdFamiliesByPhone.get(phoneDigits)!;
        isLinked = true;
      } else if (guardianNorm && createdFamiliesByGuardian.has(guardianNorm)) {
        familyId = createdFamiliesByGuardian.get(guardianNorm)!;
        isLinked = true;
      }
    }

    if (!familyId) {
      const household = r.kid_last || r.guardian_last || r.kid_first;
      const primary = guardianFull || `${household} Guardian`;
      const famIns = await env.DB.prepare(
        `INSERT INTO families (org_id, household_name, primary_contact_name, relationship, phone, email, language, created_from, created_at)
         VALUES (?, ?, ?, 'Guardian', ?, ?, ?, 'csv import', ?)`,
      ).bind(orgId, household, primary, r.guardian_phone || null, emailNorm || null, r.language, now).run();
      familyId = Number(famIns.meta.last_row_id);
      familiesCreated++;
      if (!emailNorm) missingEmailCount++;
      track('family', familyId);

      if (emailNorm) createdFamiliesByEmail.set(emailNorm, familyId);
      if (phoneDigits.length >= 7) createdFamiliesByPhone.set(phoneDigits, familyId);
      if (guardianNorm) createdFamiliesByGuardian.set(guardianNorm, familyId);

      const famAlias = await env.DB.prepare(
        `INSERT OR IGNORE INTO aliases (org_id, entity, entity_id, raw_text, normalized, source, probability, first_seen_at)
         VALUES (?, 'family', ?, ?, ?, 'form', 1, ?) RETURNING id`,
      ).bind(orgId, familyId, primary, normalize(primary), now).first<{ id: number }>();
      if (famAlias?.id) track('alias', famAlias.id);
    } else {
      linkedCount++;
      if (guardianFull) {
        const famAlias = await env.DB.prepare(
          `INSERT OR IGNORE INTO aliases (org_id, entity, entity_id, raw_text, normalized, source, probability, first_seen_at)
           VALUES (?, 'family', ?, ?, ?, 'form', 0.95, ?) RETURNING id`,
        ).bind(orgId, familyId, guardianFull, normalize(guardianFull), now).first<{ id: number }>();
        if (famAlias?.id) track('alias', famAlias.id);
      }
    }

    const progItem = r.program
      ? await ensureProgram(env, orgId, r.program)
      : existingPrograms
        ? { id: existingPrograms.id, name: existingPrograms.name }
        : await ensureProgram(env, orgId, 'General');
    const siteItem = r.site ? await ensureSite(env, orgId, r.site) : null;

    const kidIns = await env.DB.prepare(
      `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, program_id, site, site_id, enrolled_at, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
    ).bind(
      orgId,
      familyId,
      r.kid_first,
      r.kid_last,
      r.school,
      r.grade,
      progItem.name,
      progItem.id,
      siteItem?.name ?? '',
      siteItem?.id ?? null,
      today,
      now,
    ).run();
    const kidId = Number(kidIns.meta.last_row_id);
    kidsCreated++;
    track('kid', kidId);

    const kidFull = `${r.kid_first} ${r.kid_last}`.trim();
    const kidAlias = await env.DB.prepare(
      `INSERT OR IGNORE INTO aliases (org_id, entity, entity_id, raw_text, normalized, source, probability, first_seen_at)
       VALUES (?, 'kid', ?, ?, ?, 'form', 1, ?) RETURNING id`,
    ).bind(orgId, kidId, kidFull, normalize(kidFull), now).first<{ id: number }>();
    if (kidAlias?.id) track('alias', kidAlias.id);

    const signupIns = await env.DB.prepare(
      `INSERT INTO signups (org_id, source, raw_json, received_at, family_id, kid_id, resolve_probability, resolved_by, status)
       VALUES (?, 'csv import', ?, ?, ?, ?, ?, 'import', ?)`,
    ).bind(
      orgId,
      JSON.stringify({
        guardian_first: r.guardian_first,
        guardian_last: r.guardian_last,
        phone: r.guardian_phone,
        email: emailNorm || undefined,
        language: r.language,
        kid_first: r.kid_first,
        kid_last: r.kid_last,
        grade: r.grade,
        school: r.school,
        program: progItem.name,
      }),
      now,
      familyId,
      kidId,
      isLinked ? 0.95 : null,
      isLinked ? 'linked' : 'new',
    ).run();
    track('signup', Number(signupIns.meta.last_row_id));
  }

  for (let i = 0; i < itemStmts.length; i += 80) {
    await env.DB.batch(itemStmts.slice(i, i + 80));
  }

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE import_batches SET kids_created = ?, families_created = ?, linked_count = ?, missing_email_count = ? WHERE id = ? AND org_id = ?`,
    ).bind(kidsCreated, familiesCreated, linkedCount, missingEmailCount, batchId, orgId),
    env.DB.prepare(
      `INSERT INTO activity (org_id, kind, text, bold, link, at) VALUES (?, 'signup', ?, ?, '/people', ?)`,
    ).bind(orgId, `Imported ${kidsCreated} ${kidsCreated === 1 ? 'kid' : 'kids'} from ${preview.filename}`, `${kidsCreated} ${kidsCreated === 1 ? 'kid' : 'kids'}`, now),
  ]);

  return {
    batch_id: batchId,
    rows_total: preview.total_rows,
    kids_created: kidsCreated,
    families_created: familiesCreated,
    linked_count: linkedCount,
    skipped_count: skippedCount,
    missing_email_count: missingEmailCount,
    undo_expires_at: undoExpiresAt,
  };
}

export async function listImports(env: Env, orgId: number): Promise<ImportBatch[]> {
  const nowSec = Math.floor(Date.now() / 1000);
  const rows = (await env.DB.prepare(
    `SELECT id, filename, rows_total, kids_created, families_created, linked_count, missing_email_count, created_at, undo_expires_at, undone_at
     FROM import_batches WHERE org_id = ? ORDER BY id DESC LIMIT 20`,
  ).bind(orgId).all()).results as Omit<ImportBatch, 'can_undo'>[];
  return rows.map((r) => ({
    ...r,
    can_undo: !r.undone_at && nowSec <= r.undo_expires_at,
  }));
}

export async function undoImport(env: Env, orgId: number, batchId: number): Promise<ImportUndoResponse> {
  const batch = await env.DB.prepare(
    `SELECT id, undo_expires_at, undone_at FROM import_batches WHERE id = ? AND org_id = ?`,
  ).bind(batchId, orgId).first<{ id: number; undo_expires_at: number; undone_at: string | null }>();
  if (!batch) throw new HttpError(404, 'no_import', 'That import does not exist.');
  if (batch.undone_at) throw new HttpError(400, 'already_undone', 'This import has already been undone.');
  if (Math.floor(Date.now() / 1000) > batch.undo_expires_at) {
    throw new HttpError(400, 'undo_expired', 'Imports can only be undone within 24 hours.');
  }

  const org = await getOrg(env, orgId);
  const items = (await env.DB.prepare(
    `SELECT entity, entity_id FROM import_batch_items WHERE org_id = ? AND batch_id = ? ORDER BY id DESC`,
  ).bind(orgId, batchId).all()).results as { entity: 'family' | 'kid' | 'signup' | 'alias'; entity_id: number }[];

  const signupIds = items.filter((i) => i.entity === 'signup').map((i) => i.entity_id);
  const aliasIds = items.filter((i) => i.entity === 'alias').map((i) => i.entity_id);
  const kidIds = items.filter((i) => i.entity === 'kid').map((i) => i.entity_id);
  const familyIds = items.filter((i) => i.entity === 'family').map((i) => i.entity_id);

  let removedSignups = 0;
  let removedAliases = 0;
  let removedKids = 0;
  let removedFamilies = 0;
  let keptKidsWithAttendance = 0;

  for (const id of signupIds) {
    const r = await env.DB.prepare(`DELETE FROM signups WHERE id = ? AND org_id = ?`).bind(id, orgId).run();
    removedSignups += r.meta.changes ?? 0;
  }
  for (const id of aliasIds) {
    const r = await env.DB.prepare(`DELETE FROM aliases WHERE id = ? AND org_id = ?`).bind(id, orgId).run();
    removedAliases += r.meta.changes ?? 0;
  }
  for (const id of kidIds) {
    const hasActivity = await env.DB.prepare(
      `SELECT 1 FROM attendance WHERE org_id = ? AND kid_id = ?
       UNION ALL SELECT 1 FROM followups WHERE org_id = ? AND kid_id = ?
       UNION ALL SELECT 1 FROM matches WHERE org_id = ? AND kid_id = ?
       UNION ALL SELECT 1 FROM contacts WHERE org_id = ? AND kid_id = ?
       UNION ALL SELECT 1 FROM kid_status_history WHERE org_id = ? AND kid_id = ?
       LIMIT 1`,
    ).bind(orgId, id, orgId, id, orgId, id, orgId, id, orgId, id).first();
    if (hasActivity) {
      keptKidsWithAttendance++;
      continue;
    }
    const r = await env.DB.prepare(`DELETE FROM kids WHERE id = ? AND org_id = ?`).bind(id, orgId).run();
    removedKids += r.meta.changes ?? 0;
  }
  for (const id of familyIds) {
    const hasRefs = await env.DB.prepare(
      `SELECT 1 FROM kids WHERE org_id = ? AND family_id = ?
       UNION ALL SELECT 1 FROM signups WHERE org_id = ? AND family_id = ?
       UNION ALL SELECT 1 FROM followups WHERE org_id = ? AND family_id = ?
       UNION ALL SELECT 1 FROM contacts WHERE org_id = ? AND family_id = ?
       UNION ALL SELECT 1 FROM messages WHERE org_id = ? AND family_id = ?
       LIMIT 1`,
    ).bind(orgId, id, orgId, id, orgId, id, orgId, id, orgId, id).first();
    if (hasRefs) continue;
    const r = await env.DB.prepare(`DELETE FROM families WHERE id = ? AND org_id = ?`).bind(id, orgId).run();
    removedFamilies += r.meta.changes ?? 0;
  }

  await env.DB.prepare(`UPDATE import_batches SET undone_at = ? WHERE id = ? AND org_id = ?`)
    .bind(nowISO(env, org.time_zone), batchId, orgId)
    .run();

  return {
    ok: true,
    batch_id: batchId,
    removed: {
      kids: removedKids,
      families: removedFamilies,
      signups: removedSignups,
      aliases: removedAliases,
    },
    kept_kids_with_attendance: keptKidsWithAttendance,
  };
}
