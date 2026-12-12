// Passwordless email sign-in, 30-day sliding cookie sessions, and organization staff invites.
import type { AuthOrg, AuthUser, InvitePreviewResponse, InviteRole, Role, TeamInvite, TeamMember, TeamResponse } from '../../shared/types';
import { AUTH_LINK_EMAIL, AUTH_LINK_IP, INVITE_ORG, ipKey, takeSlot } from './ratelimit';
import { type Env, HttpError, RateLimitError, sha256Hex } from './util';

export const DEMO_ORG_ID = 1;
export const SESSION_COOKIE = 'ac_session';
export const SESSION_TTL_SEC = 30 * 86400; // 30 days
export const SESSION_SLIDE_SEC = 3600; // extend if last seen >= 1 hour ago
export const LOGIN_TOKEN_TTL_SEC = 15 * 60; // 15 minutes
export const INVITE_TTL_SEC = 7 * 86400; // 7 days

export const isSelfSignupEnabled = (env: Env): boolean => env.ALLOW_SELF_SIGNUP === 'true';

export interface AuthContext {
  userId: number;
  email: string;
  name: string;
  orgId: number;
  orgName: string;
  orgSetupCompletedAt: string | null;
  role: Role;
  sessionId: number;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function hashToken(raw: string): Promise<string> {
  const bytes = new TextEncoder().encode(raw);
  return sha256Hex(bytes.slice().buffer);
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

function slugifyOrg(name: string): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36) || 'org';
  const rand = new Uint8Array(3);
  crypto.getRandomValues(rand);
  const suffix = [...rand].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${base}-${suffix}`;
}

export function readSessionCookie(req: Request): string | null {
  const header = req.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    if (name === SESSION_COOKIE) {
      const val = part.slice(idx + 1).trim();
      return val || null;
    }
  }
  return null;
}

export function sessionCookieHeader(req: Request, rawToken: string, maxAge = SESSION_TTL_SEC): string {
  const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${rawToken}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
}

export function clearSessionCookieHeader(req: Request): string {
  const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : '';
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`;
}

async function sendTransactionalEmail(env: Env, to: string, subject: string, text: string, html: string): Promise<void> {
  if (!env.EMAIL) return;
  const fromEmail = env.EMAIL_FROM || 'hello@attendclear.com';
  await env.EMAIL.send({
    from: { name: 'AttendClear', email: fromEmail },
    to,
    subject,
    text,
    html,
  });
}

async function createSession(env: Env, req: Request, userId: number, orgId: number): Promise<string> {
  const raw = randomToken();
  const tokenHash = await hashToken(raw);
  const now = nowSec();
  await env.DB.prepare(
    `INSERT INTO sessions_auth (token_hash, user_id, org_id, expires_at, last_seen_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(tokenHash, userId, orgId, now + SESSION_TTL_SEC, now, now).run();
  return sessionCookieHeader(req, raw, SESSION_TTL_SEC);
}

export async function resolveSession(
  env: Env,
  req: Request,
): Promise<{ auth: AuthContext; refreshedCookie: string | null } | null> {
  const raw = readSessionCookie(req);
  if (!raw) return null;
  const tokenHash = await hashToken(raw);
  const now = nowSec();
  const row = await env.DB.prepare(
    `SELECT s.id AS session_id, s.user_id, s.org_id, s.expires_at, s.last_seen_at,
            u.email, u.name, m.role, o.name AS org_name, o.setup_completed_at
     FROM sessions_auth s
     JOIN users u ON u.id = s.user_id
     JOIN memberships m ON m.user_id = s.user_id AND m.org_id = s.org_id
     JOIN organizations o ON o.id = s.org_id
     WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?`,
  ).bind(tokenHash, now).first<{
    session_id: number;
    user_id: number;
    org_id: number;
    expires_at: number;
    last_seen_at: number;
    email: string;
    name: string;
    role: Role;
    org_name: string;
    setup_completed_at: string | null;
  }>();
  if (!row) return null;

  let refreshedCookie: string | null = null;
  if (now - row.last_seen_at >= SESSION_SLIDE_SEC) {
    await env.DB.prepare(`UPDATE sessions_auth SET expires_at = ?, last_seen_at = ? WHERE id = ? AND org_id = ?`)
      .bind(now + SESSION_TTL_SEC, now, row.session_id, row.org_id)
      .run();
    refreshedCookie = sessionCookieHeader(req, raw, SESSION_TTL_SEC);
  }

  return {
    auth: {
      userId: row.user_id,
      email: row.email,
      name: row.name,
      orgId: row.org_id,
      orgName: row.org_name,
      orgSetupCompletedAt: row.setup_completed_at ?? null,
      role: row.role,
      sessionId: row.session_id,
    },
    refreshedCookie,
  };
}

export async function requestSignInLink(
  env: Env,
  req: Request,
  body: { email?: string; org_name?: string; name?: string },
): Promise<{ ok: true; message: string }> {
  const ipRl = await takeSlot(env.DB, 'auth_link:ip', await ipKey(req), AUTH_LINK_IP.limit, AUTH_LINK_IP.windowSec);
  if (!ipRl.allowed) throw new RateLimitError(ipRl.retryAfter, 'Too many sign-in link requests. Please try again in a few minutes.');

  const pendingOrgName = String(body.org_name || '').trim().slice(0, 120) || null;
  if (pendingOrgName && !isSelfSignupEnabled(env)) {
    throw new HttpError(
      403,
      'self_signup_disabled',
      'New workspaces are currently invite only. Request early access and we will set up your organization.',
    );
  }

  const email = String(body.email || '').trim().toLowerCase().slice(0, 200);
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'invalid_email', 'Enter a valid email address.');

  const emailKey = await hashToken(email);
  const emailRl = await takeSlot(env.DB, 'auth_link:email', emailKey, AUTH_LINK_EMAIL.limit, AUTH_LINK_EMAIL.windowSec);
  if (!emailRl.allowed) throw new RateLimitError(emailRl.retryAfter, 'Too many sign-in links requested for this email. Please wait a few minutes.');

  const pendingUserName = String(body.name || '').trim().slice(0, 120) || null;
  const generic = { ok: true as const, message: 'If that email has an account, we sent a sign-in link.' };

  const origin = new URL(req.url).origin;
  const now = nowSec();

  if (pendingOrgName) {
    const raw = randomToken();
    const tokenHash = await hashToken(raw);
    await env.DB.prepare(
      `INSERT INTO login_tokens (token_hash, email, pending_org_name, pending_user_name, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(tokenHash, email, pendingOrgName, pendingUserName, now + LOGIN_TOKEN_TTL_SEC, now).run();

    const url = `${origin}/auth/verify?token=${encodeURIComponent(raw)}`;
    const safeOrg = escapeHtml(pendingOrgName);
    await sendTransactionalEmail(
      env,
      email,
      `Finish setting up ${pendingOrgName} on AttendClear`,
      `Use this one-time link to finish setting up ${pendingOrgName} on AttendClear:\n\n${url}\n\nThis link expires in 15 minutes. If you did not request it, you can ignore this email.`,
      `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#111;">
        <h2 style="margin:0 0 12px;font-size:20px;">Set up ${safeOrg} on AttendClear</h2>
        <p style="margin:0 0 20px;line-height:1.5;color:#444;">Click the button below to confirm your email and create your organization. This link works once and expires in 15 minutes.</p>
        <p style="margin:0 0 20px;"><a href="${url}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:12px 20px;border-radius:999px;font-weight:600;">Continue to AttendClear</a></p>
        <p style="margin:0;font-size:13px;color:#666;">If you did not request this email, you can safely ignore it.</p>
      </div>`,
    );
    return generic;
  }

  const existing = await env.DB.prepare(
    `SELECT u.id AS user_id, m.org_id, o.name AS org_name
     FROM users u
     JOIN memberships m ON m.user_id = u.id
     JOIN organizations o ON o.id = m.org_id
     WHERE u.email = ?
     ORDER BY m.id ASC LIMIT 1`,
  ).bind(email).first<{ user_id: number; org_id: number; org_name: string }>();

  if (!existing) return generic;

  const raw = randomToken();
  const tokenHash = await hashToken(raw);
  await env.DB.prepare(
    `INSERT INTO login_tokens (token_hash, email, org_id, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).bind(tokenHash, email, existing.org_id, now + LOGIN_TOKEN_TTL_SEC, now).run();

  const url = `${origin}/auth/verify?token=${encodeURIComponent(raw)}`;
  const safeOrg = escapeHtml(existing.org_name);
  await sendTransactionalEmail(
    env,
    email,
    'Your AttendClear sign-in link',
    `Use this one-time link to sign in to ${existing.org_name} on AttendClear:\n\n${url}\n\nThis link expires in 15 minutes. If you did not request it, you can ignore this email.`,
    `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#111;">
      <h2 style="margin:0 0 12px;font-size:20px;">Sign in to AttendClear</h2>
      <p style="margin:0 0 20px;line-height:1.5;color:#444;">Click the button below to sign in to ${safeOrg}. This link works once and expires in 15 minutes.</p>
      <p style="margin:0 0 20px;"><a href="${url}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:12px 20px;border-radius:999px;font-weight:600;">Sign in to AttendClear</a></p>
      <p style="margin:0;font-size:13px;color:#666;">If you did not request this email, you can safely ignore it.</p>
    </div>`,
  );
  return generic;
}

export async function verifySignInLink(
  env: Env,
  req: Request,
  rawToken: string,
): Promise<{ cookie: string; user: AuthUser; org: AuthOrg; role: Role }> {
  const token = String(rawToken || '').trim();
  if (!token) throw new HttpError(400, 'missing_token', 'The sign-in link is missing a token.');
  const tokenHash = await hashToken(token);
  const now = nowSec();

  const row = await env.DB.prepare(
    `UPDATE login_tokens
     SET used_at = ?
     WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
     RETURNING id, email, org_id, pending_org_name, pending_user_name`,
  ).bind(now, tokenHash, now).first<{
    id: number;
    email: string;
    org_id: number | null;
    pending_org_name: string | null;
    pending_user_name: string | null;
  }>();

  if (!row) {
    throw new HttpError(400, 'invalid_token', 'This sign-in link is expired or has already been used. Request a new link.');
  }

  if (row.pending_org_name && !isSelfSignupEnabled(env)) {
    throw new HttpError(
      403,
      'self_signup_disabled',
      'New workspaces are currently invite only. Request early access and we will set up your organization.',
    );
  }

  let user = await env.DB.prepare(`SELECT id, email, name FROM users WHERE email = ?`).bind(row.email).first<AuthUser>();
  if (!user) {
    const ins = await env.DB.prepare(`INSERT INTO users (email, name) VALUES (?, ?)`).bind(row.email, row.pending_user_name || '').run();
    user = { id: Number(ins.meta.last_row_id), email: row.email, name: row.pending_user_name || '' };
  } else if (row.pending_user_name && !user.name) {
    await env.DB.prepare(`UPDATE users SET name = ? WHERE id = ?`).bind(row.pending_user_name, user.id).run();
    user = { ...user, name: row.pending_user_name };
  }

  let org: AuthOrg;
  let role: Role;

  if (row.pending_org_name) {
    const slug = slugifyOrg(row.pending_org_name);
    const ins = await env.DB.prepare(`INSERT INTO organizations (slug, name) VALUES (?, ?)`).bind(slug, row.pending_org_name).run();
    const orgId = Number(ins.meta.last_row_id);
    await env.DB.prepare(`INSERT OR IGNORE INTO memberships (user_id, org_id, role) VALUES (?, ?, 'owner')`).bind(user.id, orgId).run();
    org = { id: orgId, name: row.pending_org_name, slug };
    role = 'owner';
  } else {
    const mem = row.org_id
      ? await env.DB.prepare(
          `SELECT m.org_id, m.role, o.name, o.slug FROM memberships m JOIN organizations o ON o.id = m.org_id WHERE m.user_id = ? AND m.org_id = ?`,
        ).bind(user.id, row.org_id).first<{ org_id: number; role: Role; name: string; slug: string }>()
      : await env.DB.prepare(
          `SELECT m.org_id, m.role, o.name, o.slug FROM memberships m JOIN organizations o ON o.id = m.org_id WHERE m.user_id = ? ORDER BY m.id ASC LIMIT 1`,
        ).bind(user.id).first<{ org_id: number; role: Role; name: string; slug: string }>();

    if (!mem) throw new HttpError(403, 'no_membership', 'No organization is linked to this email yet.');
    org = { id: mem.org_id, name: mem.name, slug: mem.slug };
    role = mem.role;
  }

  const cookie = await createSession(env, req, user.id, org.id);
  return { cookie, user, org, role };
}

export async function logoutSession(env: Env, req: Request): Promise<string> {
  const raw = readSessionCookie(req);
  if (raw) {
    const tokenHash = await hashToken(raw);
    await env.DB.prepare(`UPDATE sessions_auth SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL`)
      .bind(nowSec(), tokenHash)
      .run();
  }
  return clearSessionCookieHeader(req);
}

export async function listTeam(env: Env, auth: AuthContext): Promise<TeamResponse> {
  const org = await env.DB.prepare(
    `SELECT id, slug, name, time_zone, fiscal_year_start_month, office_phone FROM organizations WHERE id = ?`,
  ).bind(auth.orgId).first<AuthOrg>();
  if (!org) throw new HttpError(404, 'no_org', 'Organization not found.');

  const members = (await env.DB.prepare(
    `SELECT u.id, u.email, u.name, m.role, m.created_at
     FROM memberships m JOIN users u ON u.id = m.user_id
     WHERE m.org_id = ? ORDER BY m.id ASC`,
  ).bind(auth.orgId).all()).results as unknown as TeamMember[];

  const invites: TeamInvite[] = auth.role === 'owner'
    ? ((await env.DB.prepare(
        `SELECT id, email, role, expires_at, created_at
         FROM invites
         WHERE org_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?
         ORDER BY id DESC`,
      ).bind(auth.orgId, nowSec()).all()).results as unknown as TeamInvite[])
    : [];

  return { org, role: auth.role, members, invites };
}

export async function createInvite(
  env: Env,
  req: Request,
  auth: AuthContext,
  body: { email?: string; role?: string },
): Promise<TeamInvite> {
  if (auth.role !== 'owner') {
    throw new HttpError(403, 'forbidden', 'Only organization owners can invite team members.');
  }
  const rl = await takeSlot(env.DB, 'invites:org', String(auth.orgId), INVITE_ORG.limit, INVITE_ORG.windowSec);
  if (!rl.allowed) throw new RateLimitError(rl.retryAfter, 'Too many invites sent this hour. Please try again later.');

  const email = String(body.email || '').trim().toLowerCase().slice(0, 200);
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'invalid_email', 'Enter a valid email address.');
  const role: InviteRole = body.role === 'owner' ? 'owner' : body.role === 'staff' || !body.role ? 'staff' : (() => {
    throw new HttpError(400, 'invalid_role', 'Role must be staff or owner.');
  })();

  const existingMember = await env.DB.prepare(
    `SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? AND u.email = ?`,
  ).bind(auth.orgId, email).first();
  if (existingMember) throw new HttpError(409, 'already_member', 'That person is already on your team.');

  const raw = randomToken();
  const tokenHash = await hashToken(raw);
  const now = nowSec();
  const expiresAt = now + INVITE_TTL_SEC;
  const ins = await env.DB.prepare(
    `INSERT INTO invites (token_hash, org_id, email, role, invited_by_user_id, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(tokenHash, auth.orgId, email, role, auth.userId, expiresAt, now).run();

  const origin = new URL(req.url).origin;
  const url = `${origin}/invite?token=${encodeURIComponent(raw)}`;
  const safeOrg = escapeHtml(auth.orgName);
  const roleWord = role === 'owner' ? 'an owner' : 'a staff member';
  await sendTransactionalEmail(
    env,
    email,
    `You are invited to ${auth.orgName} on AttendClear`,
    `You have been invited to join ${auth.orgName} on AttendClear as ${roleWord}.\n\nAccept your invite here:\n${url}\n\nThis link expires in 7 days.`,
    `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#111;">
      <h2 style="margin:0 0 12px;font-size:20px;">Join ${safeOrg} on AttendClear</h2>
      <p style="margin:0 0 20px;line-height:1.5;color:#444;">You were invited to join ${safeOrg} as ${roleWord}. Click below to accept your invite and sign in. This link expires in 7 days.</p>
      <p style="margin:0 0 20px;"><a href="${url}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:12px 20px;border-radius:999px;font-weight:600;">Accept invite</a></p>
      <p style="margin:0;font-size:13px;color:#666;">If you were not expecting this invite, you can ignore this email.</p>
    </div>`,
  );

  return { id: Number(ins.meta.last_row_id), email, role, expires_at: expiresAt, created_at: now };
}

export async function revokeInvite(env: Env, auth: AuthContext, inviteId: number): Promise<{ ok: true }> {
  if (auth.role !== 'owner') {
    throw new HttpError(403, 'forbidden', 'Only organization owners can cancel invites.');
  }
  const row = await env.DB.prepare(
    `UPDATE invites
     SET revoked_at = ?
     WHERE id = ? AND org_id = ? AND accepted_at IS NULL AND revoked_at IS NULL
     RETURNING id`,
  ).bind(nowSec(), inviteId, auth.orgId).first<{ id: number }>();
  if (!row) throw new HttpError(404, 'no_invite', 'That invite does not exist.');
  return { ok: true };
}

export async function removeMember(env: Env, auth: AuthContext, targetUserId: number): Promise<{ ok: true }> {
  if (auth.role !== 'owner') {
    throw new HttpError(403, 'forbidden', 'Only organization owners can remove team members.');
  }
  if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
    throw new HttpError(404, 'not_found', 'Member not found.');
  }

  // R2-4: Atomic conditional DELETE preventing a race that removes the last owner.
  const del = await env.DB.prepare(
    `DELETE FROM memberships
     WHERE org_id = ? AND user_id = ?
       AND (role <> 'owner' OR (SELECT COUNT(*) FROM memberships WHERE org_id = ? AND role = 'owner') > 1)`,
  ).bind(auth.orgId, targetUserId, auth.orgId).run();

  const changes = Number(del.meta?.changes ?? 0);
  if (changes === 0) {
    const stillMember = await env.DB.prepare(
      `SELECT 1 FROM memberships WHERE org_id = ? AND user_id = ?`,
    ).bind(auth.orgId, targetUserId).first();
    if (stillMember) {
      throw new HttpError(400, 'last_owner', 'You cannot remove the last owner of this organization.');
    }
    throw new HttpError(404, 'not_found', 'Member not found.');
  }

  // R2-3: Only after membership is deleted, revoke sessions, login tokens, and all pending invites for that email.
  const userRow = await env.DB.prepare(`SELECT email FROM users WHERE id = ?`)
    .bind(targetUserId).first<{ email: string }>();
  const now = nowSec();
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `UPDATE sessions_auth SET revoked_at = ? WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL`,
    ).bind(now, auth.orgId, targetUserId),
  ];
  if (userRow?.email) {
    stmts.push(
      env.DB.prepare(
        `UPDATE login_tokens SET used_at = ? WHERE org_id = ? AND lower(email) = lower(?) AND used_at IS NULL`,
      ).bind(now, auth.orgId, userRow.email),
      env.DB.prepare(
        `UPDATE invites SET revoked_at = ? WHERE org_id = ? AND lower(email) = lower(?) AND accepted_at IS NULL AND revoked_at IS NULL`,
      ).bind(now, auth.orgId, userRow.email),
    );
  }
  await env.DB.batch(stmts);
  return { ok: true };
}

export async function previewInvite(env: Env, rawToken: string): Promise<InvitePreviewResponse> {
  const token = String(rawToken || '').trim();
  if (!token) return { valid: false };
  const tokenHash = await hashToken(token);
  const row = await env.DB.prepare(
    `SELECT i.email, i.role, o.name AS org_name
     FROM invites i
     JOIN organizations o ON o.id = i.org_id
     WHERE i.token_hash = ? AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?`,
  ).bind(tokenHash, nowSec()).first<{ email: string; role: InviteRole; org_name: string }>();
  if (!row) return { valid: false };
  return { valid: true, org_name: row.org_name, email: row.email, role: row.role };
}

export async function acceptInvite(
  env: Env,
  req: Request,
  body: { token?: string; name?: string },
): Promise<{ cookie: string; user: AuthUser; org: AuthOrg; role: Role }> {
  const token = String(body.token || '').trim();
  if (!token) throw new HttpError(400, 'missing_token', 'The invite link is missing a token.');
  const tokenHash = await hashToken(token);
  const now = nowSec();
  const displayName = String(body.name || '').trim().slice(0, 120);

  const invite = await env.DB.prepare(
    `UPDATE invites
     SET accepted_at = ?
     WHERE token_hash = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?
     RETURNING id, org_id, email, role`,
  ).bind(now, tokenHash, now).first<{ id: number; org_id: number; email: string; role: InviteRole }>();

  if (!invite) {
    throw new HttpError(400, 'invalid_invite', 'This invite link is expired, canceled, or has already been used.');
  }

  let user = await env.DB.prepare(`SELECT id, email, name FROM users WHERE email = ?`).bind(invite.email).first<AuthUser>();
  if (!user) {
    const ins = await env.DB.prepare(`INSERT INTO users (email, name) VALUES (?, ?)`).bind(invite.email, displayName).run();
    user = { id: Number(ins.meta.last_row_id), email: invite.email, name: displayName };
  } else if (displayName && !user.name) {
    await env.DB.prepare(`UPDATE users SET name = ? WHERE id = ?`).bind(displayName, user.id).run();
    user = { ...user, name: displayName };
  }

  // R2-3: Never overwrite or elevate an existing member's role via a stale invite.
  await env.DB.prepare(
    `INSERT INTO memberships (user_id, org_id, role) VALUES (?, ?, ?)
     ON CONFLICT(user_id, org_id) DO NOTHING`,
  ).bind(user.id, invite.org_id, invite.role).run();

  const membership = await env.DB.prepare(
    `SELECT role FROM memberships WHERE user_id = ? AND org_id = ?`,
  ).bind(user.id, invite.org_id).first<{ role: Role }>();
  if (!membership) throw new HttpError(403, 'no_membership', 'Could not verify organization membership.');

  const org = await env.DB.prepare(`SELECT id, slug, name FROM organizations WHERE id = ?`).bind(invite.org_id).first<AuthOrg>();
  if (!org) throw new HttpError(404, 'no_org', 'Organization not found.');

  const cookie = await createSession(env, req, user.id, org.id);
  return { cookie, user, org, role: membership.role };
}

export async function pruneAuth(db: D1Database): Promise<void> {
  const now = nowSec();
  const staleRevoked = now - 86400;
  await db.batch([
    db.prepare(`DELETE FROM sessions_auth WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)`).bind(now, staleRevoked),
    db.prepare(`DELETE FROM login_tokens WHERE expires_at < ? OR (used_at IS NOT NULL AND used_at < ?)`).bind(now, staleRevoked),
  ]);
}
