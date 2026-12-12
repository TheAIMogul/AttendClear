#!/usr/bin/env node
/**
 * Staging-only backup restore CLI helper for AttendClear.
 *
 * Calls POST /api/org/backups/restore on a staging instance where ALLOW_RESTORE=true.
 * Never targets production (production does not set ALLOW_RESTORE and returns 404).
 *
 * Usage:
 *   SESSION_COOKIE="ac_session=..." node scripts/restore-backup.mjs \
 *     --url https://staging.attendclear.com \
 *     --key backups/org/2/2026-12-12.json
 *
 *   Or with a local backup JSON file:
 *   SESSION_COOKIE="ac_session=..." node scripts/restore-backup.mjs \
 *     --url http://127.0.0.1:8787 \
 *     --file ./backup.json
 */
import { readFileSync } from 'node:fs';

function arg(name) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : null;
}

const baseUrl = (arg('url') || 'https://staging.attendclear.com').replace(/\/+$/, '');
const key = arg('key');
const file = arg('file');
const cookie = process.env.SESSION_COOKIE || '';

if (!cookie) {
  console.error('Error: set SESSION_COOKIE="ac_session=<owner-session-token>" in your environment.');
  process.exit(1);
}
if (!key && !file) {
  console.error('Error: pass either --key backups/org/<id>/<date>.json or --file <path/to/backup.json>.');
  process.exit(1);
}

const origin = new URL(baseUrl).origin;
const body = key
  ? { key }
  : { payload: JSON.parse(readFileSync(file, 'utf8')) };

const res = await fetch(`${origin}/api/org/backups/restore`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Origin: origin,
    Cookie: cookie,
  },
  body: JSON.stringify(body),
});

const text = await res.text();
if (!res.ok) {
  console.error(`Restore failed (${res.status}): ${text}`);
  process.exit(1);
}
console.log(text);
