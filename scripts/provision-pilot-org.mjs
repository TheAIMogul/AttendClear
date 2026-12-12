#!/usr/bin/env node
/**
 * Pilot organization provisioning CLI for AttendClear.
 *
 * Creates a new organization row in Cloudflare D1 and inserts a one-time
 * 7-day owner invite (storing ONLY the SHA-256 hex digest of the 32-byte
 * random token in `invites`). Prints the one-time invite URL so an operator
 * can hand it directly to the pilot organization's director.
 *
 * Usage:
 *   node scripts/provision-pilot-org.mjs \
 *     --env production \
 *     --name "Miami Youth Pilot" \
 *     --owner-email "director@example.org" \
 *     --time-zone "America/New_York" \
 *     --fy-start 7 \
 *     --host "https://attendclear.com" \
 *     [--dry-run]
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INVITE_TTL_SEC = 7 * 86400; // 7 days (matches worker/lib/auth.ts)

function hasControlChar(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const DEFAULT_HOSTS = {
  staging: 'https://staging.attendclear.com',
  production: 'https://attendclear.com',
};

const VALUE_FLAGS = new Set([
  'env',
  'name',
  'owner-email',
  'time-zone',
  'fy-start',
  'host',
]);

function usage() {
  return [
    'Usage: node scripts/provision-pilot-org.mjs --env <staging|production> --name "<Org Name>" --owner-email "<email>" [options]',
    '',
    'Required:',
    '  --env <staging|production>   Target Cloudflare Worker / D1 environment',
    '  --name "<Org Name>"          Organization display name (1-120 chars)',
    '  --owner-email "<email>"      Initial owner email address',
    '',
    'Optional:',
    '  --time-zone "<IANA TZ>"      IANA time zone (default: America/New_York)',
    '  --fy-start <1..12>           Fiscal year start month 1-12 (default: 7)',
    '  --host "<url>"               Invite link origin (default: env host)',
    '  --dry-run                    Print exact SQL and invite preview without executing',
    '  -h, --help                   Show this help message',
  ].join('\n');
}

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { dryRun: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      opts.help = true;
      continue;
    }
    if (token === '--dry-run') {
      opts.dryRun = true;
      continue;
    }
    if (!token.startsWith('--')) {
      fail(`Unexpected positional argument: ${token}\n\n${usage()}`);
    }
    const eqIdx = token.indexOf('=');
    const key = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
    if (!VALUE_FLAGS.has(key)) {
      fail(`Unknown flag: --${key}\n\n${usage()}`);
    }
    let val;
    if (eqIdx >= 0) {
      val = token.slice(eqIdx + 1);
    } else {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        fail(`Missing value for --${key}`);
      }
      val = next;
      i++;
    }
    opts[key] = val;
  }
  return opts;
}

function validateTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
  } catch {
    fail(`Invalid IANA time zone: "${tz}"`);
  }
}

function normalizeHost(rawHost, envName) {
  const input = (rawHost || DEFAULT_HOSTS[envName]).trim();
  const withScheme = /^https?:\/\//i.test(input) ? input : `https://${input}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    fail(`Invalid --host URL: "${input}"`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    fail(`--host must use https:// or http:// (got "${parsed.protocol}")`);
  }
  if (parsed.username || parsed.password) {
    fail('--host must not include embedded credentials');
  }
  return parsed.origin;
}

function slugifyOrg(name) {
  const base = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36) || 'org';
  const suffix = randomBytes(3).toString('hex');
  return `${base}-${suffix}`;
}

function sqlQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  console.log(usage());
  process.exit(0);
}

const envName = String(opts.env || '').trim();
if (envName !== 'staging' && envName !== 'production') {
  fail(`--env must be "staging" or "production" (got "${envName || ''}").\n\n${usage()}`);
}

const orgName = String(opts.name || '').trim();
if (!orgName || orgName.length > 120 || hasControlChar(orgName)) {
  fail('--name is required, must be 1-120 characters, and cannot contain control characters.');
}

const ownerEmail = String(opts['owner-email'] || '').trim().toLowerCase();
if (!ownerEmail || ownerEmail.length > 200 || hasControlChar(ownerEmail) || !EMAIL_RE.test(ownerEmail)) {
  fail(`--owner-email must be a valid email address (got "${ownerEmail || ''}").`);
}

const timeZone = String(opts['time-zone'] || 'America/New_York').trim();
if (!timeZone || hasControlChar(timeZone)) {
  fail('--time-zone must be a valid IANA time zone.');
}
validateTimeZone(timeZone);

const fyStartRaw = opts['fy-start'] === undefined ? '7' : String(opts['fy-start']).trim();
if (!/^\d+$/.test(fyStartRaw)) {
  fail(`--fy-start must be an integer between 1 and 12 (got "${fyStartRaw}").`);
}
const fyStart = Number(fyStartRaw);
if (!Number.isInteger(fyStart) || fyStart < 1 || fyStart > 12) {
  fail(`--fy-start must be between 1 and 12 (got "${fyStartRaw}").`);
}

const hostOrigin = normalizeHost(opts.host, envName);
const slug = slugifyOrg(orgName);

// 32 random bytes base64url-encoded; only the SHA-256 hex digest is ever persisted in D1.
const rawToken = randomBytes(32).toString('base64url');
const tokenHash = createHash('sha256').update(rawToken, 'utf8').digest('hex');

const nowSec = Math.floor(Date.now() / 1000);
const expiresAt = nowSec + INVITE_TTL_SEC;
const expiresIso = new Date(expiresAt * 1000).toISOString();

const insertOrgSql = `INSERT INTO organizations (slug, name, time_zone, fiscal_year_start_month) VALUES (${sqlQuote(slug)}, ${sqlQuote(orgName)}, ${sqlQuote(timeZone)}, ${fyStart});`;
const insertInviteSql = `INSERT INTO invites (token_hash, org_id, email, role, invited_by_user_id, expires_at, created_at) VALUES (${sqlQuote(tokenHash)}, (SELECT id FROM organizations WHERE slug = ${sqlQuote(slug)}), ${sqlQuote(ownerEmail)}, 'owner', NULL, ${expiresAt}, ${nowSec});`;
const combinedSql = `${insertOrgSql} ${insertInviteSql}`;

const inviteUrl = `${hostOrigin}/invite?token=${encodeURIComponent(rawToken)}`;

if (opts.dryRun) {
  console.log('=== DRY RUN (no changes written to D1) ===');
  console.log(`Environment:       ${envName}`);
  console.log(`Organization:      ${orgName}`);
  console.log(`Slug:              ${slug}`);
  console.log(`Time zone:         ${timeZone}`);
  console.log(`Fiscal year start: month ${fyStart}`);
  console.log(`Owner email:       ${ownerEmail}`);
  console.log(`Invite role:       owner`);
  console.log(`Invite expires:    ${expiresIso} (7 days)`);
  console.log(`Token SHA-256:     ${tokenHash}`);
  console.log('');
  console.log('SQL to execute:');
  console.log(`  ${insertOrgSql}`);
  console.log(`  ${insertInviteSql}`);
  console.log('');
  console.log('Wrangler command:');
  console.log(`  wrangler d1 execute DB --remote --env ${envName} --yes --command ${JSON.stringify(combinedSql)}`);
  console.log('');
  console.log('Preview one-time owner invite URL (not active until provisioned without --dry-run):');
  console.log(`  ${inviteUrl}`);
  process.exit(0);
}

console.log(`Provisioning "${orgName}" (${slug}) in D1 (${envName})...`);
execFileSync(
  'npx',
  ['wrangler', 'd1', 'execute', 'DB', '--remote', '--env', envName, '--yes', '--command', combinedSql],
  { stdio: 'inherit' },
);

console.log('');
console.log('Provisioned pilot organization:');
console.log(`  Environment:       ${envName}`);
console.log(`  Organization:      ${orgName}`);
console.log(`  Slug:              ${slug}`);
console.log(`  Time zone:         ${timeZone}`);
console.log(`  Fiscal year start: month ${fyStart}`);
console.log(`  Owner email:       ${ownerEmail}`);
console.log(`  Invite expires:    ${expiresIso} (7 days)`);
console.log('');
console.log('One-time owner invite URL (send directly to the pilot director; not stored in D1):');
console.log(`  ${inviteUrl}`);
