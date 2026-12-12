// Capture pipeline: photo → R2 → durable Workflow (validate → vision → QR-first roster match → score preview → save) → staff confirm.
import type {
  Candidate, ConfirmRequest, ConfirmResponse, Mark, PrintableSheetRow, Program, ReadResponse, ReadRow, Severity, SheetStatusResponse, UploadResponse,
} from '../../shared/types';
import { SAMPLES, VERIFIED_READS } from '../seed/samples';
import { decide, readSheet, type SheetRead } from './ai';
import { featuresFor, refreshFollowups, ruleSeverity } from './followups';
import { getOrg } from './org';
import { parseQrPayload } from './printable';
import { isProgramPrivate, isSessionPrivate, notPrivateKidSql } from './privacy';
import { type Env, HttpError, addDays, isDemo, md, nameScore, normalize, nowISO, sha256Hex, shortSite, time12, toBase64, todayISO } from './util';

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heim', 'heis', 'hevm', 'hevs']);

/** Sniffs JPEG, PNG, or HEIC/HEIF magic bytes; returns null for any other payload (including HTML/SVG/scripts). */
export function detectImageMime(bytes: ArrayBuffer): 'image/jpeg' | 'image/png' | 'image/heic' | null {
  const b = new Uint8Array(bytes);
  if (b.length < 12) return null;
  // JPEG: FF D8 FF
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
    && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a
  ) return 'image/png';
  // ISO BMFF / HEIC: bytes 4..7 == 'ftyp' and bytes 8..11 in HEIC brand list
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11]).toLowerCase();
    if (HEIC_BRANDS.has(brand)) return 'image/heic';
  }
  return null;
}

type Row = Record<string, any>;
const SITES = ['Citrus Grove MS', 'West Little River CC', 'Tidepath office'];
const SITE_KEY: Record<string, string> = { 'Citrus Grove MS': 'CG', 'West Little River CC': 'WLR', 'Tidepath office': 'OFF' };

async function resolveQrForOrg(
  env: Env,
  orgId: number,
  qrPayload?: string | null,
  includePrivate = false,
): Promise<{ printedSheetId: number; qrPayload: string } | null> {
  const parsed = parseQrPayload(qrPayload);
  // STRICT tenant check: ignore any QR belonging to another org
  if (!parsed || parsed.orgId !== orgId) return null;
  const hit = await env.DB.prepare(`SELECT id, program_id, program FROM printed_sheets WHERE id = ? AND org_id = ?`)
    .bind(parsed.sheetId, orgId).first<{ id: number; program_id: number | null; program: string | null }>();
  if (!hit) return null;
  if (!includePrivate && (await isProgramPrivate(env, orgId, hit.program_id, hit.program))) return null;
  return { printedSheetId: hit.id, qrPayload: qrPayload!.trim() };
}

async function storePhoto(
  env: Env,
  orgId: number,
  bytes: ArrayBuffer,
  mime: string,
  photoUrl: string | null,
  t0: number,
  staffName?: string,
  qrPayload?: string | null,
  includePrivate = false,
): Promise<UploadResponse> {
  const org = await getOrg(env, orgId);
  const sha = await sha256Hex(bytes);
  const qr = await resolveQrForOrg(env, orgId, qrPayload, includePrivate);

  const existing = await env.DB.prepare('SELECT id, status, captured_at, photo_url, printed_sheet_id FROM sessions WHERE org_id=? AND photo_sha256=?')
    .bind(orgId, sha).first<Row>();
  if (existing) {
    if (!includePrivate && (await isSessionPrivate(env, orgId, existing.id))) {
      throw new HttpError(404, 'no_session', 'That sheet does not exist.');
    }
    if (existing.status === 'confirmed') {
      return {
        session_id: existing.id,
        photo_url: existing.photo_url,
        status: 'already_captured',
        captured_at: existing.captured_at,
        upload_ms: Date.now() - t0,
        qr_matched: !!existing.printed_sheet_id,
        printed_sheet_id: existing.printed_sheet_id ?? null,
      };
    }
    if (qr && !existing.printed_sheet_id) {
      await env.DB.prepare(`UPDATE sessions SET printed_sheet_id=?, qr_payload=? WHERE id=? AND org_id=?`)
        .bind(qr.printedSheetId, qr.qrPayload, existing.id, orgId).run();
    }
    return {
      session_id: existing.id,
      photo_url: existing.photo_url,
      status: 'reading',
      upload_ms: Date.now() - t0,
      qr_matched: !!(qr || existing.printed_sheet_id),
      printed_sheet_id: qr?.printedSheetId ?? existing.printed_sheet_id ?? null,
    };
  }
  let url = photoUrl;
  let key: string | null = null;
  if (!url) {
    const ext = mime === 'image/png' ? 'png' : mime === 'image/heic' ? 'heic' : 'jpg';
    key = `org/${orgId}/uploads/${sha.slice(0, 24)}.${ext}`;
    await env.PHOTOS.put(key, bytes, { httpMetadata: { contentType: mime } });
    url = `/api/photos/${key}`;
  }
  const actor = staffName?.trim() || (isDemo(env) ? env.STAFF_NAME : 'Staff');
  const r = await env.DB.prepare(
    `INSERT INTO sessions (org_id, program, site, held_at, source, photo_key, photo_url, photo_sha256, printed_sheet_id, qr_payload, status, captured_by, created_at)
     VALUES (?, 'mentoring', '', ?, 'photo', ?, ?, ?, ?, ?, 'uploaded', ?, ?)`,
  ).bind(orgId, todayISO(env, org.time_zone), key, url, sha, qr?.printedSheetId ?? null, qr?.qrPayload ?? null, actor, nowISO(env, org.time_zone)).run();
  return {
    session_id: Number(r.meta.last_row_id),
    photo_url: url,
    status: 'reading',
    upload_ms: Date.now() - t0,
    qr_matched: !!qr,
    printed_sheet_id: qr?.printedSheetId ?? null,
  };
}

export async function upload(
  env: Env,
  orgId: number,
  file: File,
  staffName?: string,
  qrPayload?: string | null,
  includePrivate = false,
): Promise<UploadResponse> {
  const t0 = Date.now();
  if (!file || !file.size) throw new HttpError(400, 'no_photo', 'Attach a photo of the sheet.');
  if (file.size > 12 * 1024 * 1024) throw new HttpError(413, 'too_big', 'That photo is over 12 MB. Try again with a smaller one.');
  const bytes = await file.arrayBuffer();
  const detected = detectImageMime(bytes);
  if (!detected) throw new HttpError(400, 'invalid_photo', 'Upload a JPEG, PNG, or HEIC photo.');
  return storePhoto(env, orgId, bytes, detected, null, t0, staffName, qrPayload, includePrivate);
}

export async function captureSample(env: Env, orgId: number, origin: string, key: string): Promise<UploadResponse> {
  const t0 = Date.now();
  const s = SAMPLES.find((x) => x.key === key);
  if (!s) throw new HttpError(404, 'no_sample', 'That sample sheet does not exist.');
  const res = await env.ASSETS.fetch(new Request(new URL(s.photo_url, origin)));
  if (!res.ok) throw new HttpError(500, 'asset', 'Could not load the sample photo.');
  return storePhoto(env, orgId, await res.arrayBuffer(), 'image/jpeg', s.photo_url, t0);
}

async function photoBytes(env: Env, origin: string, s: Row): Promise<{ bytes: ArrayBuffer; mime: string }> {
  if (s.photo_key && (String(s.photo_key).startsWith('org/') || String(s.photo_key).startsWith('uploads/'))) {
    const o = await env.PHOTOS.get(s.photo_key);
    if (!o) throw new HttpError(404, 'photo_missing', 'The photo for this sheet is missing.');
    return { bytes: await o.arrayBuffer(), mime: o.httpMetadata?.contentType || 'image/jpeg' };
  }
  const res = await env.ASSETS.fetch(new Request(new URL(s.photo_url, origin)));
  return { bytes: await res.arrayBuffer(), mime: 'image/jpeg' };
}

function parseDate(s: string, fallback: string): string {
  const m = s.match(/(\d{1,2})\s*[/.-]\s*(\d{1,2})\s*[/.-]\s*(\d{2,4})/);
  if (m) { const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]); return `${y}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`; }
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  return fallback;
}
function parseSite(env: Env, s: string): { site: string; conf: number } {
  if (isDemo(env)) {
    const n = normalize(s);
    if (n.includes('citrus')) return { site: 'Citrus Grove MS', conf: 0.95 };
    if (n.includes('little river') || n.includes('wlr') || n.includes('river')) return { site: 'West Little River CC', conf: 0.93 };
    if (n.includes('office')) return { site: 'Tidepath office', conf: 0.9 };
    return { site: SITES[0], conf: 0.3 };
  }
  const trimmed = s.trim();
  return trimmed ? { site: trimmed, conf: 0.85 } : { site: 'Main site', conf: 0.3 };
}
function parseProgram(env: Env, s: string): Program {
  const n = normalize(s);
  if (isDemo(env)) return n.includes('work') ? 'workshop' : n.includes('couns') ? 'counseling' : 'mentoring';
  return s.trim() || 'General';
}

/** Candidate generation in code: blocking by site/program plus string similarity and the alias table. */
async function candidatesFor(
  env: Env,
  orgId: number,
  rows: SheetRead['rows'],
  site: string,
  program: string,
  includePrivate = false,
) {
  const privKidClause = includePrivate ? '' : ` AND ${notPrivateKidSql('k')}`;
  const kids = (await env.DB.prepare(`SELECT k.id, k.first_name, k.last_name, k.preferred_name, k.grade, k.school, k.program, k.site,
      (SELECT m.full_name FROM matches x JOIN mentors m ON m.id=x.mentor_id AND m.org_id=x.org_id WHERE x.org_id=k.org_id AND x.kid_id=k.id AND x.ended_at IS NULL LIMIT 1) mentor
    FROM kids k WHERE k.org_id=?${privKidClause} AND k.status != 'exited'`).bind(orgId).all()).results as Row[];
  const aliasRows = (await env.DB.prepare(`SELECT entity_id, raw_text FROM aliases WHERE org_id=? AND entity='kid'`).bind(orgId).all()).results as Row[];
  const aliasMap = new Map<number, string[]>();
  for (const a of aliasRows) aliasMap.set(a.entity_id, [...(aliasMap.get(a.entity_id) || []), a.raw_text]);
  return rows.map((r) => {
    const scored = kids.map((k) => {
      let s = nameScore(r.name_as_written, k.preferred_name && normalize(r.name_as_written).startsWith(normalize(k.preferred_name)) ? k.preferred_name : k.first_name, k.last_name, aliasMap.get(k.id) || []);
      if (k.site === site) s += 0.06;
      if (normalize(k.program) === normalize(program)) s += 0.04;
      return { k, s, aliases: aliasMap.get(k.id) || [] };
    }).sort((a, b) => b.s - a.s).slice(0, 5).filter((c, i) => i < 3 || c.s > 0.45);
    return { row: r, cands: scored };
  });
}

/* ---------------- Composable JSON-serializable Workflow Steps ---------------- */
export interface ValidateStepOutput {
  session_id: number;
  photo_key: string | null;
  photo_url: string;
  photo_sha256: string | null;
  printed_sheet_id: number | null;
  cached_read: ReadResponse | null;
}

export interface VisionStepOutput {
  readOut: SheetRead;
  source: ReadResponse['read_source'];
  model: string;
  readMs: number;
  photo_url: string;
  photo_sha256: string | null;
}

export interface MatchStepOutput {
  session_id: number;
  photo_url: string;
  header: ReadResponse['header'];
  program_id: number | null;
  site_id: number | null;
  rows: ReadRow[];
  readMs: number;
  matchMs: number;
  source: ReadResponse['read_source'];
  model: string;
  decisionsOk: boolean;
}

/** Step 1: Validate session ownership, privacy, confirmation status, and cache hit. */
export async function validatePhotoStep(
  env: Env,
  orgId: number,
  sessionId: number,
  includePrivate = false,
): Promise<ValidateStepOutput> {
  const s = await env.DB.prepare('SELECT id, status, captured_at, held_at, photo_key, photo_url, photo_sha256, printed_sheet_id, read_json FROM sessions WHERE id=? AND org_id=?')
    .bind(sessionId, orgId).first<Row>();
  if (!s) throw new HttpError(404, 'no_session', 'That sheet does not exist.');
  if (!includePrivate && (await isSessionPrivate(env, orgId, sessionId))) {
    throw new HttpError(404, 'no_session', 'That sheet does not exist.');
  }
  if (s.status === 'confirmed') throw new HttpError(409, 'already_captured', `This sheet was already captured on ${md(s.captured_at || s.held_at)}.`);
  let cached: ReadResponse | null = null;
  if (s.read_json) {
    try {
      const parsed = JSON.parse(s.read_json);
      if (parsed && Array.isArray(parsed.rows)) cached = parsed as ReadResponse;
    } catch { /* ignore invalid cache */ }
  }
  return {
    session_id: sessionId,
    photo_key: s.photo_key ?? null,
    photo_url: s.photo_url ?? '',
    photo_sha256: s.photo_sha256 ?? null,
    printed_sheet_id: s.printed_sheet_id ?? null,
    cached_read: cached,
  };
}

/** Step 2: Load photo bytes from R2/assets inside this step and run vision + doubtful-mark check. */
export async function visionReadStep(env: Env, orgId: number, origin: string, sessionId: number): Promise<VisionStepOutput> {
  const s = await env.DB.prepare('SELECT id, photo_key, photo_url, photo_sha256 FROM sessions WHERE id=? AND org_id=?').bind(sessionId, orgId).first<Row>();
  if (!s) throw new HttpError(404, 'no_session', 'That sheet does not exist.');
  const { bytes, mime } = await photoBytes(env, origin, s);
  const tRead = Date.now();
  let readOut: SheetRead;
  let source: ReadResponse['read_source'] = 'live';
  let model = env.VISION_MODEL as string;
  const verified = isDemo(env) ? VERIFIED_READS[s.photo_sha256] : undefined;
  try {
    const r = await readSheet(env, orgId, bytes, mime, verified ? { primaryOnly: true, primaryTimeoutMs: 25000 } : {});
    readOut = r.read;
    model = r.model;
  } catch (e) {
    if (!verified) throw new HttpError(502, 'read_failed', "Couldn't read this sheet. Try a clearer photo, or type the names.");
    console.error('vision failed, using verified read', e);
    readOut = { header: verified.header, rows: verified.rows.map(({ row_index, name_as_written, mark }) => ({ row_index, name_as_written, mark })) };
    source = 'verified_fallback';
  }

  const doubtful = readOut.rows.filter((r) => r.name_as_written.trim() && r.mark !== 'present');
  if (doubtful.length && source === 'live') {
    try {
      const ans = await decide(
        env,
        orgId,
        'mark_check',
        { sheet: 'Attendance sheet with numbered rows and a HERE ✓ column on the right.', rows: doubtful.map((r) => ({ row: r.row_index })) },
        doubtful.map((r) => ({
          type: 'choice' as const,
          name: `m${r.row_index}`,
          instructions: `Look closely at numbered row ${r.row_index} on the photo. What is in its HERE ✓ box at the right edge?`,
          choices: [
            { value: 'present', description: 'A complete check mark' },
            { value: 'unclear', description: 'A partial, short, faint or half-finished mark' },
            { value: 'absent', description: 'Empty, no ink at all' },
          ],
        })),
        'Read the check marks on this attendance sheet photo.',
        `data:${mime};base64,${toBase64(bytes)}`,
      );
      for (const r of doubtful) {
        const a = ans.get(`m${r.row_index}`);
        if (a && a.type === 'choice') {
          const pU = a.probabilities.find((x) => x.value === 'unclear')?.probability ?? 0;
          r.mark = pU >= 0.35 ? 'unclear' : (a.choice as Mark);
        }
      }
    } catch (e) { console.error('mark check failed', e); }
  }
  return { readOut, source, model, readMs: Date.now() - tRead, photo_url: s.photo_url, photo_sha256: s.photo_sha256 ?? null };
}

/** Step 3: QR-first header & pre-printed roster matching, with candidate blocking + Decisions fallback for walk-ins or non-QR sheets. */
export async function matchRosterStep(
  env: Env,
  orgId: number,
  sessionId: number,
  vision: VisionStepOutput,
  includePrivate = false,
): Promise<MatchStepOutput> {
  const org = await getOrg(env, orgId);
  const today = todayISO(env, org.time_zone);
  const tMatch = Date.now();
  const s = await env.DB.prepare(`SELECT id, printed_sheet_id FROM sessions WHERE id=? AND org_id=?`).bind(sessionId, orgId).first<Row>();
  if (!s) throw new HttpError(404, 'no_session', 'That sheet does not exist.');
  if (!includePrivate && (await isSessionPrivate(env, orgId, sessionId))) {
    throw new HttpError(404, 'no_session', 'That sheet does not exist.');
  }

  const printed = s.printed_sheet_id
    ? await env.DB.prepare(`SELECT * FROM printed_sheets WHERE id=? AND org_id=?`).bind(s.printed_sheet_id, orgId).first<Row>()
    : null;
  if (printed && !includePrivate && (await isProgramPrivate(env, orgId, printed.program_id, printed.program))) {
    throw new HttpError(404, 'no_session', 'That sheet does not exist.');
  }

  const rows = vision.readOut.rows.filter((r) => r.name_as_written.trim());
  const parsedSite = parseSite(env, vision.readOut.header.site);
  const site: string = printed ? printed.site : parsedSite.site;
  const siteId: number | null = printed ? (printed.site_id ?? null) : null;
  const program: Program = printed ? printed.program : parseProgram(env, vision.readOut.header.program);
  const programId: number | null = printed ? (printed.program_id ?? null) : null;
  if (!includePrivate && (await isProgramPrivate(env, orgId, programId, program))) {
    throw new HttpError(404, 'no_session', 'That sheet does not exist.');
  }
  const heldAt: string = printed ? printed.held_at : parseDate(vision.readOut.header.date, today);

  const facRaw = printed?.facilitator_name || vision.readOut.header.facilitator || '';
  const facName = normalize(facRaw).split(' ')[0];
  const mentors = (await env.DB.prepare('SELECT id, full_name FROM mentors WHERE org_id=?').bind(orgId).all()).results as Row[];
  const fac = facName ? (mentors.find((m) => normalize(m.full_name).split(' ')[0] === facName) ?? null) : null;
  const headerConf = printed ? 1.0 : Number((parsedSite.conf * (fac ? 1 : 0.7)).toFixed(2));

  const verified = isDemo(env) && vision.photo_sha256 ? VERIFIED_READS[vision.photo_sha256] : undefined;
  const boxes = verified?.rows ?? [];

  // Pass 1 (QR-printed sheet): match pre-printed roster rows directly without an AI call
  const qrResolved = new Map<number, ReadRow>();
  const remainingRows: SheetRead['rows'] = [];

  if (printed) {
    const rosterRows: PrintableSheetRow[] = JSON.parse(printed.roster_json || '[]');
    const rosterKidIds = rosterRows.map((x) => x.kid_id);
    const kidMeta = new Map<number, Row>();
    if (rosterKidIds.length) {
      const ph = rosterKidIds.map(() => '?').join(',');
      const privKidClause = includePrivate ? '' : ` AND ${notPrivateKidSql('k')}`;
      const metaRows = (await env.DB.prepare(
        `SELECT k.id, k.first_name, k.last_name, k.school, k.grade, k.program,
          (SELECT m.full_name FROM matches x JOIN mentors m ON m.id=x.mentor_id AND m.org_id=x.org_id WHERE x.org_id=k.org_id AND x.kid_id=k.id AND x.ended_at IS NULL LIMIT 1) mentor
         FROM kids k WHERE k.org_id=? AND k.id IN (${ph})${privKidClause}`,
      ).bind(orgId, ...rosterKidIds).all()).results as Row[];
      for (const m of metaRows) kidMeta.set(m.id, m);
    }

    for (const r of rows) {
      let hit: PrintableSheetRow | null = null;
      const byIndex = rosterRows.find((rr) => rr.row_index === r.row_index);
      if (byIndex) {
        const [bf, ...bl] = byIndex.name.split(' ');
        if (nameScore(r.name_as_written, bf, bl.join(' ')) >= 0.65) hit = byIndex;
      }
      if (!hit) {
        const scored = rosterRows
          .map((rr) => {
            const [bf, ...bl] = rr.name.split(' ');
            return { rr, s: nameScore(r.name_as_written, bf, bl.join(' ')) };
          })
          .sort((a, b) => b.s - a.s)[0];
        if (scored && scored.s >= 0.85) hit = scored.rr;
      }

      if (hit && kidMeta.has(hit.kid_id)) {
        const km = kidMeta.get(hit.kid_id)!;
        const cand: Candidate = {
          kid_id: km.id,
          name: `${km.first_name} ${km.last_name}`.trim(),
          school: km.school || '',
          grade: km.grade || '',
          program: km.program || program,
          mentor: km.mentor ?? null,
          probability: 0.99,
        };
        qrResolved.set(r.row_index, {
          row_index: r.row_index,
          raw_text: r.name_as_written,
          mark: r.mark as Mark,
          bbox: boxes.find((x) => x.row_index === r.row_index)?.bbox ?? null,
          candidates: [cand],
          best: { kid_id: km.id, probability: 0.99 },
          decision: 'auto',
          new_spelling: false,
          mark_question: r.mark === 'unclear',
        });
      } else {
        remainingRows.push(r);
      }
    }
  } else {
    remainingRows.push(...rows);
  }

  // Pass 2: candidate blocking + Decisions API for non-QR sheets and walk-in rows
  let decisionsOk = true;
  const fallbackResolved = new Map<number, ReadRow>();

  if (remainingRows.length) {
    const blocks = await candidatesFor(env, orgId, remainingRows, site, program, includePrivate);
    const questions = blocks.flatMap((b) => b.cands.map((c) => ({
      type: 'predicate' as const,
      name: `r${b.row.row_index}_k${c.k.id}`,
      instructions: `Is the handwritten row R${b.row.row_index} ("${b.row.name_as_written}") the same child as enrolled kid K${c.k.id}? Consider nicknames, missing accents, abbreviations like "Rmz" for Ramírez, initials, and that this sheet is from ${site} ${program}. A different first name is a different child.`,
    })));
    const data = {
      sheet: { site, program, date: heldAt, facilitator: facRaw },
      rows: blocks.map((b) => ({ id: `R${b.row.row_index}`, text: b.row.name_as_written })),
      candidates: [...new Map(blocks.flatMap((b) => b.cands.map((c) => [c.k.id, c.k]))).values()].map((k) => ({
        id: `K${k.id}`,
        name: `${k.first_name} ${k.last_name}`,
        nickname: k.preferred_name,
        program: k.program,
        site: k.site,
        also_written_as: (blocks.flatMap((b) => b.cands).find((c) => c.k.id === k.id)?.aliases || []).slice(0, 6),
      })),
    };
    let probs = new Map<string, number>();
    if (questions.length) {
      try {
        const ans = await decide(env, orgId, 'name_match', data, questions, 'A program manager photographed a paper attendance sheet. Match each handwritten row to an enrolled kid only when it is clearly the same child.');
        for (const [k, v] of ans) if (v.type === 'predicate') probs.set(k, v.probability);
      } catch (e) {
        console.error('decisions failed, using string similarity', e);
        decisionsOk = false;
        probs = new Map(blocks.flatMap((b) => b.cands.map((c) => [`r${b.row.row_index}_k${c.k.id}`, Math.min(0.97, Math.max(0, (c.s - 0.35) / 0.6))] as [string, number])));
      }
    }
    for (const b of blocks) {
      const cands: Candidate[] = b.cands
        .map((c) => ({ kid_id: c.k.id, name: `${c.k.first_name} ${c.k.last_name}`, school: c.k.school || '', grade: c.k.grade || '', program: c.k.program, mentor: c.k.mentor, probability: Number((probs.get(`r${b.row.row_index}_k${c.k.id}`) ?? 0).toFixed(2)) }))
        .sort((a, b2) => b2.probability - a.probability);
      const best = cands[0] && cands[0].probability >= 0.5 ? { kid_id: cands[0].kid_id, probability: cands[0].probability } : null;
      const decision: ReadRow['decision'] = !best ? 'new' : best.probability >= 0.85 ? 'auto' : 'ask';
      const bestCand = best ? b.cands.find((c) => c.k.id === best.kid_id) : null;
      const newSpelling = !!bestCand && !bestCand.aliases.map(normalize).includes(normalize(b.row.name_as_written));
      fallbackResolved.set(b.row.row_index, {
        row_index: b.row.row_index,
        raw_text: b.row.name_as_written,
        mark: b.row.mark as Mark,
        bbox: boxes.find((x) => x.row_index === b.row.row_index)?.bbox ?? null,
        candidates: cands.slice(0, 3),
        best,
        decision,
        new_spelling: newSpelling,
        mark_question: b.row.mark === 'unclear',
      });
    }
  }

  const outRows: ReadRow[] = rows
    .map((r) => qrResolved.get(r.row_index) ?? fallbackResolved.get(r.row_index))
    .filter((x): x is ReadRow => !!x);

  return {
    session_id: sessionId,
    photo_url: vision.photo_url,
    header: {
      program,
      site,
      held_at: heldAt,
      time: time12(program === 'mentoring' ? (site === 'Citrus Grove MS' ? '16:00' : '16:30') : '18:00'),
      facilitator: fac?.full_name ?? facRaw,
      facilitator_mentor_id: fac?.id ?? null,
      confidence: headerConf,
    },
    program_id: programId,
    site_id: siteId,
    rows: outRows,
    readMs: vision.readMs,
    matchMs: Date.now() - tMatch,
    source: vision.source,
    model: vision.model,
    decisionsOk,
  };
}

/** Step 4: Preview follow-up changes (rules-only, instant). */
export async function scorePreviewStep(env: Env, orgId: number, matched: MatchStepOutput): Promise<ReadResponse> {
  const org = await getOrg(env, orgId);
  const today = todayISO(env, org.time_zone);
  const autoRows = matched.rows.filter((r) => r.best && r.decision === 'auto');
  const feats = await featuresFor(env, orgId, autoRows.map((r) => r.best!.kid_id));
  const openSev = new Map<number, Severity>(((await env.DB.prepare(`SELECT kid_id, severity FROM followups WHERE org_id=? AND status='open'`).bind(orgId).all()).results as Row[]).map((r) => [r.kid_id, r.severity]));
  const changes: ReadResponse['preview']['followup_changes'] = [];
  for (const f of feats) {
    const row = autoRows.find((r) => r.best!.kid_id === f.kid_id)!;
    if (row.mark !== 'absent' && !openSev.get(f.kid_id)) continue;
    const sessions = [...f.sessions, { date: matched.header.held_at, mark: row.mark }];
    let consecutive = 0;
    for (let i = sessions.length - 1; i >= 0; i--) {
      if (sessions[i].mark === 'absent') consecutive++;
      else if (sessions[i].mark === 'present') break;
    }
    const misses30 = sessions.filter((x) => x.mark === 'absent' && x.date > addDays(today, -30)).length;
    const to = ruleSeverity({ consecutive_misses: consecutive, misses_30d: misses30, last_contact: f.last_contact, sessions }, today);
    const from = openSev.get(f.kid_id) ?? null;
    if (to !== (from ?? 'fine')) changes.push({ kid_id: f.kid_id, kid_name: f.name, from, to });
  }
  return {
    session_id: matched.session_id,
    photo_url: matched.photo_url,
    header: matched.header,
    rows: matched.rows,
    timings: { upload_ms: 0, read_ms: matched.readMs, match_ms: matched.matchMs },
    read_source: matched.source,
    models: {
      vision: matched.source === 'live' ? matched.model : 'verified copy',
      decisions: matched.decisionsOk ? env.DECISIONS_MODEL : 'string similarity (offline)',
    },
    preview: {
      attendance: matched.rows.length,
      new_spellings: matched.rows.filter((r) => r.new_spelling).length,
      hours: matched.header.program === 'mentoring' || matched.header.program === 'workshop' ? 2 : 0,
      facilitator: matched.header.facilitator,
      followup_changes: changes,
    },
  };
}

/** Step 5: Persist read_json and session header metadata. */
export async function saveReadStep(
  env: Env,
  orgId: number,
  sessionId: number,
  resp: ReadResponse,
  ids?: { programId?: number | null; siteId?: number | null },
): Promise<void> {
  const org = await getOrg(env, orgId);
  await env.DB.prepare(
    `UPDATE sessions SET program=?, program_id=COALESCE(?, program_id), site=?, site_id=COALESCE(?, site_id), held_at=?, facilitator_mentor_id=?, header_confidence=?, read_json=?, read_source=?, status='read', workflow_status='complete', workflow_error=NULL WHERE id=? AND org_id=?`,
  ).bind(
    resp.header.program,
    ids?.programId ?? null,
    resp.header.site,
    ids?.siteId ?? null,
    resp.header.held_at,
    resp.header.facilitator_mentor_id,
    resp.header.confidence,
    JSON.stringify(resp),
    resp.read_source,
    sessionId,
    orgId,
  ).run();
  await env.DB.prepare(`INSERT INTO activity (org_id, kind, text, bold, link, at) VALUES (?, 'read', ?, ?, ?, ?)`)
    .bind(orgId, `Read ${resp.rows.length} names from the ${shortSite(env, resp.header.site)} ${resp.header.program} sheet`, `${resp.rows.length} names`, `/snap/${sessionId}`, nowISO(env, org.time_zone)).run();
}

/** Synchronous read entry point (reuses the exact 5 workflow steps). */
export async function read(
  env: Env,
  orgId: number,
  origin: string,
  sessionId: number,
  includePrivate = false,
): Promise<ReadResponse> {
  const v = await validatePhotoStep(env, orgId, sessionId, includePrivate);
  if (v.cached_read) return v.cached_read;
  const vis = await visionReadStep(env, orgId, origin, sessionId);
  const matched = await matchRosterStep(env, orgId, sessionId, vis, includePrivate);
  if (!includePrivate && (await isProgramPrivate(env, orgId, matched.program_id, matched.header.program))) {
    throw new HttpError(404, 'no_session', 'That sheet does not exist.');
  }
  const resp = await scorePreviewStep(env, orgId, matched);
  await saveReadStep(env, orgId, sessionId, resp, { programId: matched.program_id, siteId: matched.site_id });
  return resp;
}

export async function getSheetStatus(
  env: Env,
  orgId: number,
  sessionId: number,
  includePrivate = false,
): Promise<SheetStatusResponse> {
  const s = await env.DB.prepare(
    `SELECT id, status, workflow_id, workflow_status, workflow_error, printed_sheet_id, read_json FROM sessions WHERE id=? AND org_id=?`,
  ).bind(sessionId, orgId).first<Row>();
  if (!s) throw new HttpError(404, 'no_session', 'That sheet does not exist.');
  if (!includePrivate && (await isSessionPrivate(env, orgId, sessionId))) {
    throw new HttpError(404, 'no_session', 'That sheet does not exist.');
  }
  let readResp: ReadResponse | null = null;
  if (s.read_json) {
    try { readResp = JSON.parse(s.read_json) as ReadResponse; } catch { readResp = null; }
  }
  const wfStatus: SheetStatusResponse['workflow_status'] = s.workflow_status
    ?? (s.status === 'read' || s.status === 'confirmed' ? 'complete' : null);
  return {
    session_id: s.id,
    status: s.status,
    workflow_id: s.workflow_id ?? null,
    workflow_status: wfStatus,
    workflow_error: s.workflow_error ?? null,
    qr_matched: !!s.printed_sheet_id,
    read: readResp,
  };
}

export async function confirm(
  env: Env,
  orgId: number,
  sessionId: number,
  body: ConfirmRequest,
  staffName?: string,
  includePrivate = false,
): Promise<ConfirmResponse> {
  const t0 = Date.now();
  const org = await getOrg(env, orgId);
  const s = await env.DB.prepare('SELECT * FROM sessions WHERE id=? AND org_id=?').bind(sessionId, orgId).first<Row>();
  if (!s) throw new HttpError(404, 'no_session', 'That sheet does not exist.');
  if (!includePrivate && (await isSessionPrivate(env, orgId, sessionId))) {
    throw new HttpError(404, 'no_session', 'That sheet does not exist.');
  }
  if (s.status === 'confirmed') throw new HttpError(409, 'already_captured', `This sheet was already captured on ${md(s.captured_at || s.held_at)}.`);
  const readResp: ReadResponse | null = s.read_json ? JSON.parse(s.read_json) : null;
  const now = nowISO(env, org.time_zone);
  const actor = staffName?.trim() || (isDemo(env) ? env.STAFF_NAME : 'Staff');
  const h = body.header;
  if (!h?.program || !h.site || !h.held_at) throw new HttpError(400, 'header', 'Program, site and date are required.');
  if (!includePrivate && (await isProgramPrivate(env, orgId, null, h.program))) {
    throw new HttpError(403, 'owner_only', 'Only organization owners can confirm sheets for private programs.');
  }
  let facId = h.facilitator_mentor_id ?? null;
  if (facId !== null) {
    const validMentor = await env.DB.prepare('SELECT id FROM mentors WHERE id=? AND org_id=?').bind(facId, orgId).first();
    if (!validMentor) facId = null;
  }
  const startTime = h.program === 'mentoring' ? (h.site === 'Citrus Grove MS' ? '16:00' : '16:30') : h.program === 'workshop' ? '18:00' : '15:00';
  await env.DB.prepare(`UPDATE sessions SET program=?, site=?, held_at=?, start_time=?, facilitator_mentor_id=?, status='confirmed', captured_at=?, captured_by=? WHERE id=? AND org_id=?`)
    .bind(h.program, h.site, h.held_at, startTime, facId, now, actor, sessionId, orgId).run();
  let present = 0, absent = 0, unclear = 0, aliases = 0, newKids = 0;
  const kidIds: number[] = [];
  const stmts: D1PreparedStatement[] = [];
  const privKidClause = includePrivate ? '' : ` AND ${notPrivateKidSql('k')}`;
  for (const r of body.rows) {
    const rr = readResp?.rows.find((x) => x.row_index === r.row_index);
    const raw = rr?.raw_text ?? '';
    const bbox = rr?.bbox ? JSON.stringify(rr.bbox) : null;
    if (r.action === 'skip') { stmts.push(env.DB.prepare(`INSERT INTO attendance (org_id, session_id, kid_id, raw_text, mark, row_index, bbox, match_probability, match_method, confirmed_at) VALUES (?,?,NULL,?,?,?,?,?, 'skipped', ?)`).bind(orgId, sessionId, raw, r.mark, r.row_index, bbox, rr?.best?.probability ?? null, now)); continue; }
    let kidId = r.kid_id;
    let method: 'auto' | 'staff' | 'new' = 'staff';
    if (r.action === 'new') {
      const first = r.new_kid?.first_name?.trim() || raw.split(' ')[0] || 'New';
      const last = r.new_kid?.last_name?.trim() || raw.split(' ').slice(1).join(' ') || '';
      const defaultHood = isDemo(env) ? (h.site === 'West Little River CC' ? 'West Little River' : 'Little Havana') : '';
      const defaultSchool = isDemo(env) && h.site === 'Citrus Grove MS' ? 'Citrus Grove MS' : '';
      const fam = await env.DB.prepare(`INSERT INTO families (org_id, household_name, primary_contact_name, relationship, language, neighborhood, created_from, created_at) VALUES (?, ?, 'To be added', 'Guardian', 'en', ?, 'sheet', ?)`).bind(orgId, last || first, defaultHood, now).run();
      const k = await env.DB.prepare(`INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, site, enrolled_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .bind(orgId, fam.meta.last_row_id, first, last, defaultSchool, '', h.program, h.site, h.held_at, now).run();
      kidId = Number(k.meta.last_row_id); method = 'new'; newKids++;
      await env.DB.prepare(`INSERT INTO activity (org_id, kind, text, bold, link, at) VALUES (?, 'signup', ?, ?, ?, ?)`).bind(orgId, `New kid from the sheet: ${first} ${last}. Family details to add.`, `${first} ${last}`, `/people/kids/${kidId}`, now).run();
    } else {
      if (kidId) {
        const ownsKid = await env.DB.prepare(`SELECT k.id FROM kids k WHERE k.id=? AND k.org_id=?${privKidClause}`).bind(kidId, orgId).first();
        if (!ownsKid) throw new HttpError(404, 'no_kid', 'No such kid.');
      }
      if (rr?.best && rr.best.kid_id === kidId && rr.best.probability >= 0.85) method = 'auto';
    }
    if (!kidId) continue;
    kidIds.push(kidId);
    if (r.mark === 'present') present++; else if (r.mark === 'absent') absent++; else unclear++;
    const prob = rr?.candidates.find((c) => c.kid_id === kidId)?.probability ?? (method === 'new' ? 1 : null);
    stmts.push(env.DB.prepare(`INSERT INTO attendance (org_id, session_id, kid_id, raw_text, mark, row_index, bbox, match_probability, match_method, confirmed_at) VALUES (?,?,?,?,?,?,?,?,?,?)`).bind(orgId, sessionId, kidId, raw, r.mark, r.row_index, bbox, prob, method, now));
    if (raw) {
      const n = normalize(raw);
      const exists = await env.DB.prepare(`SELECT 1 FROM aliases WHERE org_id=? AND entity='kid' AND entity_id=? AND normalized=?`).bind(orgId, kidId, n).first();
      if (!exists) { aliases++; stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO aliases (org_id, entity, entity_id, raw_text, normalized, source, source_ref, probability, first_seen_at) VALUES (?, 'kid',?,?,?,'sheet',?,?,?)`).bind(orgId, kidId, raw, n, `session:${sessionId}:${r.row_index}`, prob, now)); }
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
  let hoursLogged = 0;
  if (facId && !(await isProgramPrivate(env, orgId, null, h.program))) {
    const key = `${facId}|${h.held_at}|${SITE_KEY[h.site] ?? h.site}|${h.program}`;
    const prior = await env.DB.prepare(`SELECT id FROM hours WHERE org_id=? AND dedupe_key=? AND superseded_by IS NULL ORDER BY id LIMIT 1`).bind(orgId, key).first<Row>();
    await env.DB.prepare(`INSERT INTO hours (org_id, mentor_id, session_id, held_on, site, program, hours, reported_at, source, raw_text, dedupe_key, superseded_by, note) VALUES (?,?,?,?,?,?,?,?, 'sheet', NULL, ?, ?, ?)`)
      .bind(orgId, facId, sessionId, h.held_at, h.site, h.program, h.program === 'workshop' ? 2.5 : 2.0, now, key, prior?.id ?? null, prior ? 'Reported twice, counted once' : null).run();
    hoursLogged = prior ? 0 : h.program === 'workshop' ? 2.5 : 2.0;
  }
  const fu = await refreshFollowups(env, orgId, [...new Set(kidIds)], { staffName: actor });
  await env.DB.prepare(`INSERT INTO activity (org_id, kind, text, bold, link, at) VALUES (?, 'alias', ?, ?, ?, ?)`)
    .bind(orgId, `Saved ${present + absent + unclear} lines from ${shortSite(env, h.site)}. Learned ${aliases} new spelling${aliases === 1 ? '' : 's'}.`, `${aliases} new spelling${aliases === 1 ? '' : 's'}`, `/report?ev=session:${sessionId}`, now).run();
  return { session_id: sessionId, attendance_written: present + absent + unclear, present, absent, unclear, aliases_learned: aliases, hours_logged: hoursLogged, new_kids: newKids, followups: { created: fu.created, updated: fu.updated }, ms: Date.now() - t0 };
}

export async function samples(env: Env, orgId: number) {
  const rows = (await env.DB.prepare(`SELECT id, photo_sha256, status FROM sessions WHERE org_id=? AND photo_sha256 IS NOT NULL`).bind(orgId).all()).results as Row[];
  return SAMPLES.map((s) => {
    const hit = rows.find((r) => r.photo_sha256 === s.photo_sha256 && r.status === 'confirmed');
    return { key: s.key, label: s.label, site: s.site, program: s.program, held_at: s.held_at, time: s.time, photo_url: s.photo_url, already_captured: !!hit, session_id: hit?.id ?? null, recommended: s.recommended && !hit };
  });
}
