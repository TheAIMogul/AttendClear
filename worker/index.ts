import { Hono, type Context } from 'hono';
import type {
  ColumnMapping, ConfirmRequest, CreateKidRequest, CreatePrintableSheetRequest, ExitKidRequest, FollowupItem, Lang,
  ManualAttendanceRequest, Mark, UpdateOrgSettingsRequest,
} from '../shared/types';
import { SEED_STATEMENTS } from './seed/seed-sql';
import * as auth from './lib/auth';
import * as backup from './lib/backup';
import { refreshFollowups, draftMessage, featuresFor } from './lib/followups';
import * as edits from './lib/edits';
import * as emailMsg from './lib/email-messaging';
import * as imports from './lib/imports';
import * as integrations from './lib/integrations';
import * as messaging from './lib/messaging';
import * as orgLib from './lib/org';
import { canSeePrivate, isFollowupPrivate, isSessionPrivate, notPrivateKidSql } from './lib/privacy';
import * as printable from './lib/printable';
import { DEMO_RESET, EARLY_TESTER_IP, SCENARIO_GLOBAL, SCENARIO_IP, SIGNUP_IP, ipKey, pruneRateLimits, takeSlot } from './lib/ratelimit';
import { renderReportPdf } from './lib/report-pdf';
import * as roster from './lib/roster';
import { buildScenario, listScenarios, sheetSvg } from './lib/scenario';
import * as sheets from './lib/sheets';
import * as signups from './lib/signups';
import * as testers from './lib/testers';
import { verifyTurnstile } from './lib/turnstile';
import { type AppMode, type Env, HttpError, RateLimitError, isDemo, localHour, nowISO, todayISO } from './lib/util';
import * as views from './lib/views';

export { SheetReadWorkflow } from './workflows/sheet-read';

type App = {
  Bindings: Env;
  Variables: {
    orgId: number;
    auth?: auth.AuthContext;
  };
};

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self' https://challenges.cloudflare.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "img-src 'self' data: blob:",
  "font-src 'self' data: https://fonts.gstatic.com",
  "connect-src 'self' https://challenges.cloudflare.com",
  "frame-src https://challenges.cloudflare.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

const PERMISSIONS_POLICY_HEADER = 'camera=(self), microphone=(), geolocation=(), payment=()';
const HSTS_HEADER = 'max-age=31536000; includeSubDomains';

const ALLOWED_PHOTO_TYPES = new Set(['image/jpeg', 'image/png', 'image/heic']);
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function isHttpsUrl(url?: string): boolean {
  if (!url) return false;
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

function applySecurityHeaders(res: Response, reqUrl?: string): Response {
  const headers = new Headers(res.headers);
  headers.set('Content-Security-Policy', CSP_HEADER);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Permissions-Policy', PERMISSIONS_POLICY_HEADER);
  if (isHttpsUrl(reqUrl)) {
    headers.set('Strict-Transport-Security', HSTS_HEADER);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

const origin = (c: Context<App>) => new URL(c.req.url).origin;
const rateLimited = (c: Context<App>, retryAfter: number, message: string) => {
  c.header('Retry-After', String(retryAfter));
  return c.json({ error: { code: 'rate_limited', message, retry_after: retryAfter } }, 429);
};
const requireOwner = (c: Context<App>, mode: AppMode, action: string) => {
  if (mode === 'product' && c.get('auth')?.role !== 'owner') {
    throw new HttpError(403, 'forbidden', `Only organization owners can ${action}.`);
  }
};
const isOwnerRole = (c: Context<App>, mode: AppMode): boolean =>
  mode === 'demo' || c.get('auth')?.role === 'owner';
const allowPrivate = (c: Context<App>, mode: AppMode): boolean =>
  canSeePrivate(mode, c.get('auth')?.role);
const staffDisplayName = (c: Context<App>, mode: AppMode): string => {
  if (mode === 'demo') return c.env.STAFF_NAME;
  const a = c.get('auth');
  if (!a) return '';
  return a.name?.trim() || a.email.split('@')[0] || '';
};

/* ---------- Demo auto-reset: any successful write marks the data changed; the cron restores it an hour later ---------- */
const NOT_DEMO_DATA = new Set(['/api/early-testers', '/api/demo/reset']);
const resetDemo = async (env: Env) => {
  await env.DB.batch([env.DB.prepare('DELETE FROM scenarios WHERE org_id = 1'), ...SEED_STATEMENTS.map((s) => env.DB.prepare(s)), env.DB.prepare(`UPDATE demo_state SET changed_at = NULL WHERE id = 1`)]);
};
const RESET_AFTER = '-1 hour';
const fu = async (env: Env, orgId: number, id: number, includePrivate = false): Promise<FollowupItem> => {
  const [item] = await views.followupItems(env, orgId, 'fu.id=?', [id], includePrivate);
  if (!item) throw new HttpError(404, 'no_followup', 'That follow-up does not exist.');
  return item;
};

const isPublicProductRoute = (method: string, path: string): boolean => {
  if (method === 'GET' && (
    path === '/api/health'
    || path === '/api/config/public'
    || path === '/api/early-testers/count'
    || path === '/api/auth/me'
    || path === '/api/invites/preview'
  )) return true;
  if (method === 'POST' && (
    path === '/api/early-testers'
    || path === '/api/auth/request-link'
    || path === '/api/auth/verify'
    || path === '/api/auth/logout'
    || path === '/api/invites/accept'
  )) return true;
  return false;
};

function isSameOriginRequest(req: Request): boolean {
  const expected = new URL(req.url).origin;
  const originHeader = req.headers.get('origin');
  if (originHeader !== null) {
    try {
      return new URL(originHeader).origin === expected;
    } catch {
      return false;
    }
  }
  return req.headers.get('sec-fetch-site') === 'same-origin';
}

export function createApp(mode: AppMode) {
  const app = new Hono<App>();

  app.use('*', async (c, next) => {
    await next();
    c.res = applySecurityHeaders(c.res, c.req.url);
  });

  app.onError((err, c) => {
    if (err instanceof RateLimitError) return applySecurityHeaders(rateLimited(c, err.retryAfter, err.message), c.req.url);
    if (err instanceof HttpError) return applySecurityHeaders(c.json({ error: { code: err.code, message: err.message } }, err.status as 400), c.req.url);
    console.error(err);
    return applySecurityHeaders(c.json({ error: { code: 'server_error', message: 'Something went wrong on our side. Try again.' } }, 500), c.req.url);
  });

  if (mode === 'demo') {
    app.use('/api/*', async (c, next) => {
      c.set('orgId', auth.DEMO_ORG_ID);
      await next();
      if (c.req.method === 'GET' || c.req.method === 'HEAD' || NOT_DEMO_DATA.has(c.req.path) || c.res.status >= 400) return;
      await c.env.DB.prepare(`UPDATE demo_state SET changed_at = datetime('now') WHERE id = 1`).run();
    });
  } else {
    app.use('/api/*', async (c, next) => {
      const method = c.req.method.toUpperCase();
      // 1) Cross-subdomain / cross-origin CSRF guard on all mutating /api/* requests
      if (MUTATING_METHODS.has(method) && !isSameOriginRequest(c.req.raw)) {
        return c.json({ error: { code: 'csrf_blocked', message: 'Cross-origin request blocked.' } }, 403);
      }

      // 2) Auth check (except public product routes)
      let refreshedCookie: string | null = null;
      if (!isPublicProductRoute(method, c.req.path)) {
        const session = await auth.resolveSession(c.env, c.req.raw);
        if (!session) {
          return c.json({ error: { code: 'unauthorized', message: 'Please sign in to continue.' } }, 401);
        }
        c.set('auth', session.auth);
        c.set('orgId', session.auth.orgId);
        refreshedCookie = session.refreshedCookie;
      }

      // 3) Strict Content-Type enforcement on mutating routes (exempt removed /api/import so it 404s)
      if (MUTATING_METHODS.has(method) && c.req.path !== '/api/import') {
        const rawCt = c.req.header('content-type');
        const mediaType = (rawCt || '').split(';')[0].trim().toLowerCase();
        if (method === 'DELETE') {
          if (rawCt && mediaType !== 'application/json') {
            return c.json({ error: { code: 'unsupported_media_type', message: 'Requests must use Content-Type: application/json.' } }, 415);
          }
        } else if (c.req.path === '/api/sheets/upload') {
          if (mediaType !== 'multipart/form-data') {
            return c.json({ error: { code: 'unsupported_media_type', message: 'Upload photos as multipart/form-data.' } }, 415);
          }
        } else if (mediaType !== 'application/json') {
          return c.json({ error: { code: 'unsupported_media_type', message: 'Requests must use Content-Type: application/json.' } }, 415);
        }
      }

      await next();
      if (refreshedCookie) c.header('Set-Cookie', refreshedCookie, { append: true });
    });
  }

  /* ---------- Public config (Turnstile site key & self-signup gate) ---------- */
  app.get('/api/config/public', (c) => c.json({
    turnstile_site_key: c.env.TURNSTILE_SITE_KEY || null,
    allow_self_signup: auth.isSelfSignupEnabled(c.env),
  }));

  /* ---------- Auth & team ---------- */
  app.get('/api/auth/me', async (c) => {
    if (mode === 'demo') {
      return c.json({
        authenticated: true,
        mode,
        user: { id: 0, email: 'demo@attendclear.com', name: c.env.STAFF_NAME },
        org: { id: auth.DEMO_ORG_ID, name: c.env.ORG_NAME, setup_completed_at: '2026-07-01T00:00:00' },
        role: 'owner' as const,
      });
    }
    const session = await auth.resolveSession(c.env, c.req.raw);
    if (!session) return c.json({ authenticated: false, mode, user: null, org: null, role: null });
    if (session.refreshedCookie) c.header('Set-Cookie', session.refreshedCookie, { append: true });
    return c.json({
      authenticated: true,
      mode,
      user: { id: session.auth.userId, email: session.auth.email, name: session.auth.name },
      org: { id: session.auth.orgId, name: session.auth.orgName, setup_completed_at: session.auth.orgSetupCompletedAt },
      role: session.auth.role,
    });
  });

  if (mode === 'product') {
    app.post('/api/auth/request-link', async (c) => {
      const body = await c.req.json<{ email?: string; org_name?: string; name?: string; turnstile_token?: string }>().catch(() => ({} as { email?: string; org_name?: string; name?: string; turnstile_token?: string }));
      await verifyTurnstile(c.env, c.req.raw, body.turnstile_token, 'signin_link');
      return c.json(await auth.requestSignInLink(c.env, c.req.raw, body));
    });
    app.post('/api/auth/verify', async (c) => {
      const body = await c.req.json<{ token?: string }>().catch(() => ({} as { token?: string }));
      const res = await auth.verifySignInLink(c.env, c.req.raw, body.token ?? '');
      c.header('Set-Cookie', res.cookie, { append: true });
      return c.json({ ok: true, user: res.user, org: res.org, role: res.role });
    });
    app.post('/api/auth/logout', async (c) => {
      const clear = await auth.logoutSession(c.env, c.req.raw);
      c.header('Set-Cookie', clear, { append: true });
      return c.json({ ok: true });
    });
    app.get('/api/invites/preview', async (c) => c.json(await auth.previewInvite(c.env, c.req.query('token') || '')));
    app.post('/api/invites/accept', async (c) => {
      const body = await c.req.json<{ token?: string; name?: string }>().catch(() => ({}));
      const res = await auth.acceptInvite(c.env, c.req.raw, body);
      c.header('Set-Cookie', res.cookie, { append: true });
      return c.json({ ok: true, user: res.user, org: res.org, role: res.role });
    });
    app.get('/api/org/team', async (c) => c.json(await auth.listTeam(c.env, c.get('auth')!)));
    app.post('/api/invites', async (c) => {
      const body = await c.req.json<{ email?: string; role?: string }>().catch(() => ({}));
      return c.json(await auth.createInvite(c.env, c.req.raw, c.get('auth')!, body), 201);
    });
    app.delete('/api/invites/:id', async (c) => c.json(await auth.revokeInvite(c.env, c.get('auth')!, Number(c.req.param('id')))));
    app.delete('/api/members/:userId', async (c) => c.json(await auth.removeMember(c.env, c.get('auth')!, Number(c.req.param('userId')))));

    // M4: Organization settings, programs & sites
    app.patch('/api/org/settings', async (c) => c.json(await orgLib.updateOrgSettings(c.env, c.get('auth')!, await c.req.json<UpdateOrgSettingsRequest>())));
    app.post('/api/org/programs', async (c) => c.json(await orgLib.createProgram(c.env, c.get('auth')!, await c.req.json()), 201));
    app.patch('/api/org/programs/:id', async (c) => c.json(await orgLib.updateProgram(c.env, c.get('auth')!, Number(c.req.param('id')), await c.req.json())));
    app.post('/api/org/sites', async (c) => c.json(await orgLib.createSite(c.env, c.get('auth')!, await c.req.json()), 201));
    app.patch('/api/org/sites/:id', async (c) => c.json(await orgLib.updateSite(c.env, c.get('auth')!, Number(c.req.param('id')), await c.req.json())));

    // M7: Owner-only R2 backups (+ staging-only restore)
    app.get('/api/org/backups', async (c) => {
      requireOwner(c, mode, 'view backups');
      return c.json(await backup.listOrgBackups(c.env, c.get('orgId')));
    });
    app.post('/api/org/backup', async (c) => {
      requireOwner(c, mode, 'run backups');
      return c.json(await backup.exportOrgBackup(c.env, c.get('orgId')), 201);
    });
    app.post('/api/org/backups/restore', async (c) => {
      const host = new URL(c.req.url).hostname.toLowerCase();
      if (
        c.env.ALLOW_RESTORE !== 'true'
        || c.env.ENV_NAME === 'production'
        || host === 'attendclear.com'
        || host === 'www.attendclear.com'
      ) {
        return c.json({ error: { code: 'not_found', message: 'No such endpoint.' } }, 404);
      }
      requireOwner(c, mode, 'restore backups');
      const orgId = c.get('orgId');
      const body = await c.req.json<{ key?: string; payload?: backup.OrgBackupPayload }>().catch(() => ({} as { key?: string; payload?: backup.OrgBackupPayload }));
      let payload: backup.OrgBackupPayload | null = null;
      if (typeof body.key === 'string' && body.key.trim()) {
        const cleanKey = body.key.trim();
        const expectedPrefix = `backups/org/${orgId}/`;
        if (!cleanKey.startsWith(expectedPrefix) || cleanKey.includes('..') || cleanKey.includes('\\') || !cleanKey.endsWith('.json')) {
          throw new HttpError(400, 'invalid_backup_key', 'Backup key is not valid for this organization.');
        }
        const obj = await c.env.PHOTOS.get(cleanKey);
        if (!obj) throw new HttpError(404, 'no_backup', 'Backup file not found.');
        try {
          payload = JSON.parse(await obj.text()) as backup.OrgBackupPayload;
        } catch {
          throw new HttpError(400, 'invalid_backup', 'Backup file is not valid JSON.');
        }
      } else if (body.payload) {
        payload = body.payload;
      } else {
        throw new HttpError(400, 'invalid_backup', 'Provide a backup key or payload to restore.');
      }
      const res = await backup.restoreOrgBackup(c.env, orgId, payload);
      return c.json({ ok: true, restored: res.restored });
    });
  }

  app.get('/api/org/settings', async (c) => c.json(await orgLib.getOrgSettingsResponse(c.env, c.get('orgId'), c.get('auth')?.role ?? 'owner', allowPrivate(c, mode))));

  /* ---------- Today ---------- */
  app.get('/api/week', async (c) => c.json(await views.week(c.env, c.get('orgId'), staffDisplayName(c, mode), allowPrivate(c, mode))));

  /* ---------- Snap, Printable QR Sheets & Manual Attendance ---------- */
  if (mode === 'demo') {
    app.get('/api/sheets/samples', async (c) => c.json(await sheets.samples(c.env, c.get('orgId'))));
    app.post('/api/sheets/samples/:key/capture', async (c) => c.json(await sheets.captureSample(c.env, c.get('orgId'), origin(c), c.req.param('key'))));
  }
  app.post('/api/sheets/printable', async (c) => c.json(await printable.createPrintableSheet(c.env, c.get('orgId'), await c.req.json<CreatePrintableSheetRequest>(), staffDisplayName(c, mode), allowPrivate(c, mode)), 201));
  app.get('/api/sheets/printable', async (c) => c.json(await printable.listPrintableSheets(c.env, c.get('orgId'), allowPrivate(c, mode))));
  app.get('/api/sheets/printable/:id', async (c) => c.json(await printable.getPrintableSheet(c.env, c.get('orgId'), Number(c.req.param('id')), allowPrivate(c, mode))));
  app.get('/api/sessions/roster', async (c) => {
    const pid = c.req.query('program_id');
    const sid = c.req.query('site_id');
    return c.json(await printable.getSessionRoster(c.env, c.get('orgId'), {
      program_id: pid ? Number(pid) : undefined,
      site_id: sid ? Number(sid) : undefined,
    }, allowPrivate(c, mode)));
  });
  app.post('/api/sessions/manual', async (c) => c.json(await printable.createManualSession(c.env, c.get('orgId'), await c.req.json<ManualAttendanceRequest>(), staffDisplayName(c, mode), allowPrivate(c, mode)), 201));
  app.post('/api/sheets/upload', async (c) => {
    const form = await c.req.formData();
    const qrRaw = form.get('qr_payload');
    const qrPayload = typeof qrRaw === 'string' ? qrRaw : null;
    return c.json(await sheets.upload(c.env, c.get('orgId'), form.get('photo') as unknown as File, staffDisplayName(c, mode), qrPayload, allowPrivate(c, mode)));
  });
  app.post('/api/sheets/:id/read', async (c) => c.json(await sheets.read(c.env, c.get('orgId'), origin(c), Number(c.req.param('id')), allowPrivate(c, mode))));
  app.post('/api/sheets/:id/read-workflow', async (c) => {
    const orgId = c.get('orgId');
    const id = Number(c.req.param('id'));
    const includePriv = allowPrivate(c, mode);
    const s = await c.env.DB.prepare(`SELECT id, status, workflow_id, read_json FROM sessions WHERE id=? AND org_id=?`).bind(id, orgId).first<{ id: number; status: string; workflow_id: string | null; read_json: string | null }>();
    if (!s) throw new HttpError(404, 'no_session', 'That sheet does not exist.');
    if (!includePriv && (await isSessionPrivate(c.env, orgId, id))) {
      throw new HttpError(404, 'no_session', 'That sheet does not exist.');
    }
    if (s.status === 'read' || s.status === 'confirmed') {
      return c.json({ session_id: id, workflow_id: s.workflow_id || `cached-${id}`, status: 'complete' as const });
    }
    const workflowId = `sheet-${orgId}-${id}-${Date.now()}`;
    await c.env.SHEET_READ_WORKFLOW.create({
      id: workflowId,
      params: { orgId, sessionId: id, origin: origin(c), includePrivate: includePriv },
    });
    await c.env.DB.prepare(`UPDATE sessions SET workflow_id=?, workflow_status='running', workflow_error=NULL WHERE id=? AND org_id=?`)
      .bind(workflowId, id, orgId).run();
    return c.json({ session_id: id, workflow_id: workflowId, status: 'running' as const });
  });
  app.get('/api/sheets/:id/status', async (c) => c.json(await sheets.getSheetStatus(c.env, c.get('orgId'), Number(c.req.param('id')), allowPrivate(c, mode))));
  app.post('/api/sheets/:id/confirm', async (c) => c.json(await sheets.confirm(c.env, c.get('orgId'), Number(c.req.param('id')), await c.req.json<ConfirmRequest>(), staffDisplayName(c, mode), allowPrivate(c, mode))));
  app.get('/api/sheets/:id/image.svg', async (c) => c.body(await sheetSvg(c.env, c.get('orgId'), Number(c.req.param('id')), allowPrivate(c, mode)), 200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': mode === 'product' ? 'private, no-store' : 'public, max-age=300' }));
  app.get('/api/photos/*', async (c) => {
    const key = c.req.path.replace(/^\/api\/photos\//, '');
    if (!key || key.startsWith('/') || key.includes('..') || key.includes('\\')) {
      return c.json({ error: { code: 'not_found', message: 'Photo not found' } }, 404);
    }
    const orgId = c.get('orgId');
    if (mode === 'product' && !key.startsWith(`org/${orgId}/`)) {
      return c.json({ error: { code: 'not_found', message: 'Photo not found' } }, 404);
    }
    // R2-1: In product mode when caller cannot see private programs, block private or unlinked session photos BEFORE hitting R2.
    if (mode === 'product' && !allowPrivate(c, mode)) {
      const sessRows = (await c.env.DB.prepare(
        `SELECT id FROM sessions WHERE org_id = ? AND photo_key = ?`,
      ).bind(orgId, key).all()).results as { id: number }[];
      if (sessRows.length === 0) {
        return c.json({ error: { code: 'not_found', message: 'Photo not found' } }, 404);
      }
      for (const row of sessRows) {
        if (await isSessionPrivate(c.env, orgId, row.id)) {
          return c.json({ error: { code: 'not_found', message: 'Photo not found' } }, 404);
        }
      }
    }
    const o = await c.env.PHOTOS.get(key);
    if (!o) return c.json({ error: { code: 'not_found', message: 'Photo not found' } }, 404);
    const ct = (o.httpMetadata?.contentType || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_PHOTO_TYPES.has(ct)) {
      return c.json({ error: { code: 'unsupported_media_type', message: 'Unsupported photo format.' } }, 415);
    }
    return new Response(o.body, {
      headers: {
        'Content-Type': ct,
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': 'inline',
        'Cache-Control': mode === 'product' ? 'private, no-store' : 'private, max-age=86400',
      },
    });
  });

  /* ---------- Calls ---------- */
  app.get('/api/calls', async (c) => {
    const orgId = c.get('orgId');
    const includePriv = allowPrivate(c, mode);
    const privKidClause = includePriv ? '' : ` AND ${notPrivateKidSql('k')}`;
    const status = c.req.query('status') || 'open';
    const where: Record<string, string> = {
      open: `fu.status='open' AND fu.severity IN ('call','urgent')`,
      watch: `fu.status='open' AND fu.severity='watch'`,
      sent: `fu.status='sent'`,
      replied: `fu.status IN ('replied','closed') AND fu.severity IN ('call','urgent')`,
    };
    const counts = (await c.env.DB.prepare(`SELECT
        SUM(fu.status='open' AND fu.severity IN ('call','urgent')) open, SUM(fu.status='sent') sent,
        SUM(fu.status IN ('replied','closed') AND fu.severity IN ('call','urgent')) replied, SUM(fu.status='open' AND fu.severity='watch') watch
        FROM followups fu JOIN kids k ON k.id=fu.kid_id AND k.org_id=fu.org_id
        WHERE fu.org_id=?${privKidClause}`).bind(orgId).first()) as Record<string, number> | null;
    let items = await views.followupItems(c.env, orgId, where[status] ?? where.open, [], includePriv);
    if (status === 'replied' || status === 'sent') items = items.sort((a, b) => (b.replied_at || b.sent_at || '').localeCompare(a.replied_at || a.sent_at || ''));
    return c.json({ counts: { open: counts?.open ?? 0, sent: counts?.sent ?? 0, replied: counts?.replied ?? 0, watch: counts?.watch ?? 0 }, items });
  });
  app.get('/api/followups/:id', async (c) => c.json(await fu(c.env, c.get('orgId'), Number(c.req.param('id')), allowPrivate(c, mode))));
  app.post('/api/followups/:id/send', async (c) => {
    const orgId = c.get('orgId');
    const id = Number(c.req.param('id'));
    const includePriv = allowPrivate(c, mode);
    if (!includePriv && (await isFollowupPrivate(c.env, orgId, id))) throw new HttpError(404, 'no_followup', 'That follow-up does not exist.');
    const body = await c.req.json<{ channel?: 'whatsapp' | 'sms' | 'email' }>().catch(() => ({} as { channel?: 'whatsapp' | 'sms' | 'email' }));
    const channel = body.channel ?? (mode === 'product' ? 'email' : 'whatsapp');
    await messaging.send(c.env, orgId, c.executionCtx, id, channel, origin(c));
    return c.json(await fu(c.env, orgId, id, includePriv));
  });
  app.post('/api/followups/:id/called', async (c) => {
    const orgId = c.get('orgId');
    const id = Number(c.req.param('id'));
    const includePriv = allowPrivate(c, mode);
    if (!includePriv && (await isFollowupPrivate(c.env, orgId, id))) throw new HttpError(404, 'no_followup', 'That follow-up does not exist.');
    const body = await c.req.json<{ note?: string }>().catch(() => ({} as { note?: string }));
    await messaging.markCalled(c.env, orgId, id, body.note);
    return c.json(await fu(c.env, orgId, id, includePriv));
  });
  app.post('/api/followups/:id/replied', async (c) => {
    const orgId = c.get('orgId');
    const id = Number(c.req.param('id'));
    const includePriv = allowPrivate(c, mode);
    if (!includePriv && (await isFollowupPrivate(c.env, orgId, id))) throw new HttpError(404, 'no_followup', 'That follow-up does not exist.');
    const body = await c.req.json<{ body?: string }>().catch(() => ({} as { body?: string }));
    await messaging.markReplied(c.env, orgId, id, body.body);
    return c.json(await fu(c.env, orgId, id, includePriv));
  });
  app.post('/api/followups/:id/not-needed', async (c) => {
    const orgId = c.get('orgId');
    const id = Number(c.req.param('id'));
    const includePriv = allowPrivate(c, mode);
    if (!includePriv && (await isFollowupPrivate(c.env, orgId, id))) throw new HttpError(404, 'no_followup', 'That follow-up does not exist.');
    await messaging.markNotNeeded(c.env, orgId, id);
    return c.json(await fu(c.env, orgId, id, includePriv));
  });
  app.post('/api/followups/:id/regenerate', async (c) => {
    const orgId = c.get('orgId');
    const org = await orgLib.getOrg(c.env, orgId);
    const id = Number(c.req.param('id'));
    const includePriv = allowPrivate(c, mode);
    if (!includePriv && (await isFollowupPrivate(c.env, orgId, id))) throw new HttpError(404, 'no_followup', 'That follow-up does not exist.');
    const body = await c.req.json<{ language?: Lang }>().catch(() => ({} as { language?: Lang }));
    const row = await c.env.DB.prepare('SELECT kid_id, language, facts_json FROM followups WHERE id=? AND org_id=?').bind(id, orgId).first<Record<string, any>>();
    if (!row) throw new HttpError(404, 'no_followup', 'That follow-up does not exist.');
    const [f] = await featuresFor(c.env, orgId, [row.kid_id]);
    if (!f) throw new HttpError(404, 'no_kid', 'No such kid.');
    const lang = (body.language || row.language) as Lang;
    const d = await draftMessage(c.env, orgId, f, lang, staffDisplayName(c, mode));
    const facts = JSON.parse(row.facts_json || '[]');
    await c.env.DB.prepare('UPDATE followups SET draft_text=?, draft_translation=?, language=?, facts_json=?, updated_at=? WHERE id=? AND org_id=?')
      .bind(d.message, d.english, lang, JSON.stringify({ facts: Array.isArray(facts) ? facts : facts.facts, highlights: d.highlights }), nowISO(c.env, org.time_zone), id, orgId).run();
    return c.json(await fu(c.env, orgId, id, includePriv));
  });
  app.patch('/api/followups/:id', async (c) => {
    const orgId = c.get('orgId');
    const org = await orgLib.getOrg(c.env, orgId);
    const id = Number(c.req.param('id'));
    const includePriv = allowPrivate(c, mode);
    const exists = await c.env.DB.prepare('SELECT id FROM followups WHERE id=? AND org_id=?').bind(id, orgId).first();
    if (!exists) throw new HttpError(404, 'no_followup', 'That follow-up does not exist.');
    if (!includePriv && (await isFollowupPrivate(c.env, orgId, id))) throw new HttpError(404, 'no_followup', 'That follow-up does not exist.');
    const { draft_text } = await c.req.json<{ draft_text: string }>();
    if (!draft_text?.trim()) throw new HttpError(400, 'empty', 'The message is empty.');
    await c.env.DB.prepare('UPDATE followups SET draft_text=?, draft_translation=NULL, updated_at=? WHERE id=? AND org_id=?').bind(draft_text.trim(), nowISO(c.env, org.time_zone), id, orgId).run();
    return c.json(await fu(c.env, orgId, id, includePriv));
  });

  /* ---------- People & Roster CRUD ---------- */
  app.get('/api/kids', async (c) => c.json(await views.kidList(c.env, c.get('orgId'), { q: c.req.query('q'), program: c.req.query('program'), site: c.req.query('site'), flag: c.req.query('flag') }, allowPrivate(c, mode))));
  app.post('/api/kids', async (c) => c.json(await roster.createKid(c.env, c.get('orgId'), await c.req.json<CreateKidRequest>(), staffDisplayName(c, mode), allowPrivate(c, mode)), 201));
  app.get('/api/kids/:id', async (c) => { const k = await views.kidDetail(c.env, c.get('orgId'), Number(c.req.param('id')), allowPrivate(c, mode)); if (!k) throw new HttpError(404, 'no_kid', 'No such kid.'); return c.json(k); });
  app.post('/api/kids/:id/exit', async (c) => {
    const body = await c.req.json<ExitKidRequest>().catch(() => ({} as ExitKidRequest));
    return c.json(await roster.exitKid(c.env, c.get('orgId'), Number(c.req.param('id')), body.note, staffDisplayName(c, mode), allowPrivate(c, mode)));
  });
  app.get('/api/families', async (c) => c.json(await views.familyList(c.env, c.get('orgId'), allowPrivate(c, mode))));
  app.get('/api/families/:id', async (c) => { const f = await views.familyDetail(c.env, c.get('orgId'), Number(c.req.param('id')), allowPrivate(c, mode)); if (!f) throw new HttpError(404, 'no_family', 'No such family.'); return c.json(f); });
  app.post('/api/families/:id/consent', async (c) => {
    const body = await c.req.json<{ consent?: boolean; method?: string }>().catch(() => ({}));
    return c.json(await emailMsg.recordConsent(c.env, c.get('orgId'), Number(c.req.param('id')), body, staffDisplayName(c, mode), allowPrivate(c, mode)));
  });
  app.get('/api/mentors', async (c) => c.json(await views.mentorList(c.env, c.get('orgId'), allowPrivate(c, mode))));
  app.get('/api/mentors/:id', async (c) => { const m = await views.mentorDetail(c.env, c.get('orgId'), Number(c.req.param('id')), allowPrivate(c, mode)); if (!m) throw new HttpError(404, 'no_mentor', 'No such mentor.'); return c.json(m); });
  app.get('/api/signups', async (c) => c.json(await views.signupList(c.env, c.get('orgId'), allowPrivate(c, mode))));
  app.post('/api/signups', async (c) => {
    const rl = await takeSlot(c.env.DB, 'signups:ip', await ipKey(c.req.raw), SIGNUP_IP.limit, SIGNUP_IP.windowSec);
    if (!rl.allowed) return rateLimited(c, rl.retryAfter, 'Too many submissions right now. Please try again later.');
    const body = await c.req.json();
    await verifyTurnstile(c.env, c.req.raw, body?.turnstile_token, 'family_signup');
    return c.json(await signups.submit(c.env, c.get('orgId'), body));
  });
  app.post('/api/early-testers', async (c) => {
    const rl = await takeSlot(c.env.DB, 'early_testers:ip', await ipKey(c.req.raw), EARLY_TESTER_IP.limit, EARLY_TESTER_IP.windowSec);
    if (!rl.allowed) return rateLimited(c, rl.retryAfter, 'Too many submissions right now. Please try again later.');
    const body = await c.req.json();
    await verifyTurnstile(c.env, c.req.raw, body?.turnstile_token, 'early_access');
    return c.json(await testers.join(c.env, body));
  });
  app.get('/api/early-testers/count', async (c) => c.json(await testers.count(c.env)));

  // M4: CSV import with column-matching preview, duplicate detection, commit & 24h undo (owner-only in product mode)
  app.post('/api/imports/preview', async (c) => {
    requireOwner(c, mode, 'import rosters');
    const body = await c.req.json<{ csv_text?: string; filename?: string; mapping?: ColumnMapping }>().catch(() => ({} as { csv_text?: string; filename?: string; mapping?: ColumnMapping }));
    return c.json(await imports.previewImport(c.env, c.get('orgId'), { csv_text: body.csv_text ?? '', filename: body.filename, mapping: body.mapping }));
  });
  app.post('/api/imports/commit', async (c) => {
    requireOwner(c, mode, 'import rosters');
    const body = await c.req.json<{ csv_text?: string; filename?: string; mapping?: ColumnMapping; skip_rows?: number[] }>();
    return c.json(await imports.commitImport(c.env, c.get('orgId'), c.get('auth')?.userId ?? null, {
      csv_text: body.csv_text ?? '',
      filename: body.filename,
      mapping: body.mapping ?? {},
      skip_rows: body.skip_rows,
    }), 201);
  });
  app.get('/api/imports', async (c) => {
    requireOwner(c, mode, 'view imports');
    return c.json(await imports.listImports(c.env, c.get('orgId')));
  });
  app.post('/api/imports/:id/undo', async (c) => {
    requireOwner(c, mode, 'undo imports');
    return c.json(await imports.undoImport(c.env, c.get('orgId'), Number(c.req.param('id'))));
  });

  app.get('/api/search', async (c) => c.json(await views.search(c.env, c.get('orgId'), c.req.query('q') || '', allowPrivate(c, mode))));

  /* ---------- Live edits ---------- */
  app.get('/api/live', async (c) => c.json(await edits.liveSummary(c.env, c.get('orgId'), allowPrivate(c, mode))));
  app.patch('/api/attendance/:id', async (c) => { const { mark } = await c.req.json<{ mark: Mark }>(); return c.json(await edits.editAttendance(c.env, c.get('orgId'), Number(c.req.param('id')), mark, staffDisplayName(c, mode), allowPrivate(c, mode))); });
  app.patch('/api/sessions/:id/attendance', async (c) => { const b = await c.req.json<{ kid_id: number; mark: Mark }>(); return c.json(await edits.addAttendance(c.env, c.get('orgId'), Number(c.req.param('id')), Number(b.kid_id), b.mark, staffDisplayName(c, mode), allowPrivate(c, mode))); });
  app.patch('/api/kids/:id', async (c) => c.json(await edits.editKid(c.env, c.get('orgId'), Number(c.req.param('id')), await c.req.json(), staffDisplayName(c, mode), { isOwner: isOwnerRole(c, mode), includePrivate: allowPrivate(c, mode) })));
  app.patch('/api/families/:id', async (c) => c.json(await edits.editFamily(c.env, c.get('orgId'), Number(c.req.param('id')), await c.req.json(), staffDisplayName(c, mode), allowPrivate(c, mode))));

  /* ---------- Report ---------- */
  const periodQuery = (c: Context<App>): views.PeriodQuery => ({
    quarter: c.req.query('quarter'),
    start: c.req.query('start'),
    end: c.req.query('end'),
  });
  app.get('/api/report', async (c) => c.json(await views.report(c.env, c.get('orgId'), periodQuery(c), allowPrivate(c, mode))));
  app.get('/api/report/export.pdf', async (c) => {
    const orgId = c.get('orgId');
    const org = await orgLib.getOrg(c.env, orgId);
    const rep = await views.report(c.env, orgId, periodQuery(c), allowPrivate(c, mode));
    const bytes = await renderReportPdf(rep);
    const filename = `${org.slug}-report-${rep.quarter}.pdf`;
    return new Response(bytes as unknown as BodyInit, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'private, no-store',
      },
    });
  });
  app.get('/api/report/evidence/:ref', async (c) => {
    const orgId = c.get('orgId');
    const includePriv = allowPrivate(c, mode);
    const ref = decodeURIComponent(c.req.param('ref'));
    if (ref.startsWith('session:')) {
      const id = Number(ref.split(':')[1]);
      const s = await c.env.DB.prepare(`SELECT s.*, m.full_name fac FROM sessions s LEFT JOIN mentors m ON m.id=s.facilitator_mentor_id AND m.org_id=s.org_id WHERE s.id=? AND s.org_id=?`).bind(id, orgId).first<Record<string, any>>();
      if (!s) throw new HttpError(404, 'no_session', 'No such sheet.');
      if (!includePriv && (await isSessionPrivate(c.env, orgId, id))) {
        throw new HttpError(404, 'no_session', 'No such sheet.');
      }
      const privKidClause = includePriv ? '' : ` AND (a.kid_id IS NULL OR ${notPrivateKidSql('k')})`;
      const rows = (await c.env.DB.prepare(`SELECT a.*, k.first_name, k.last_name FROM attendance a LEFT JOIN kids k ON k.id=a.kid_id AND k.org_id=a.org_id WHERE a.org_id=? AND a.session_id=?${privKidClause} ORDER BY a.row_index`).bind(orgId, id).all()).results as Record<string, any>[];
      const p = rows.filter((r) => r.mark === 'present').length, a = rows.filter((r) => r.mark === 'absent').length, u = rows.filter((r) => r.mark === 'unclear').length;
      return c.json({ ref, title: `${s.site} · ${s.held_at}`, value: `${rows.length} lines`, formula: `${p} here · ${a} missed · ${u} unclear. Captured ${String(s.captured_at || '').slice(0, 16).replace('T', ' ')} by ${s.captured_by || 'staff'}.`, summary: '',
        sessions: [{ session_id: id, held_at: s.held_at, site: s.site, program: s.program, facilitator: s.fac, present: p, absent: a, unclear: u, rate: p + a ? Math.round((p / (p + a)) * 1000) / 10 : null, photo_url: s.photo_url }],
        records: rows.map((r) => ({ session_id: id, held_at: s.held_at, site: s.site, row_index: r.row_index, raw_text: r.raw_text, mark: r.mark, kid_name: r.first_name ? `${r.first_name} ${r.last_name}` : null, probability: r.match_probability, photo_url: s.photo_url, bbox: r.bbox ? JSON.parse(r.bbox) : null, confirmed_at: r.confirmed_at })) });
    }
    return c.json(await views.evidence(c.env, orgId, ref, periodQuery(c), includePriv));
  });
  app.post('/api/report/snapshot', async (c) => {
    const orgId = c.get('orgId');
    const org = await orgLib.getOrg(c.env, orgId);
    const body = await c.req.json<views.PeriodQuery>().catch(() => ({} as views.PeriodQuery));
    const q: views.PeriodQuery = {
      quarter: body.quarter ?? c.req.query('quarter'),
      start: body.start ?? c.req.query('start'),
      end: body.end ?? c.req.query('end'),
    };
    const r = await views.report(c.env, orgId, q, allowPrivate(c, mode));
    const built = nowISO(c.env, org.time_zone);
    const ins = await c.env.DB.prepare(`INSERT INTO report_snapshots (org_id, quarter_label, period_start, period_end, json, built_at) VALUES (?, ?, ?, ?, ?, ?)`).bind(orgId, r.quarter, r.period.start, r.period.end, JSON.stringify(r), built).run();
    return c.json({ id: Number(ins.meta.last_row_id), built_at: built });
  });

  /* ---------- Integrations & exports (owner-only in product mode) ---------- */
  app.get('/api/integrations', async (c) => c.json(await integrations.list(c.env, c.get('orgId'))));
  app.post('/api/integrations/:key/:verb', async (c) => c.json(await integrations.action(c.env, c.get('orgId'), c.req.param('key'), c.req.param('verb'), allowPrivate(c, mode))));
  app.get('/api/export/:name', async (c) => {
    requireOwner(c, mode, 'export personal data');
    const f = await integrations.exportFile(c.env, c.get('orgId'), c.req.param('name'), allowPrivate(c, mode));
    return c.body(f.body, 200, { 'Content-Type': `${f.type}; charset=utf-8`, 'Content-Disposition': `attachment; filename="${f.filename}"` });
  });
  app.get('/api/calendar.ics', async (c) => {
    requireOwner(c, mode, 'export calendars');
    const org = await orgLib.getOrg(c.env, c.get('orgId'));
    const name = isDemo(c.env) ? 'tidepath-sessions.ics' : `${org.slug}-sessions.ics`;
    return c.body(await integrations.calendar(c.env, c.get('orgId'), allowPrivate(c, mode)), 200, { 'Content-Type': 'text/calendar; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"` });
  });

  /* ---------- Demo-only routes (absent in product mode) ---------- */
  if (mode === 'demo') {
    app.post('/api/import', async (c) => {
      const form = await c.req.formData();
      const file = form.get('file') as unknown as File | null;
      if (!file) throw new HttpError(400, 'no_file', 'Attach a CSV file.');
      return c.json(await signups.importCsv(c.env, c.get('orgId'), await file.text()));
    });

    app.get('/api/scenarios', async (c) => c.json(await listScenarios(c.env, c.get('orgId'))));
    app.post('/api/scenarios', async (c) => {
      const ipRl = await takeSlot(c.env.DB, 'scenarios:ip', await ipKey(c.req.raw), SCENARIO_IP.limit, SCENARIO_IP.windowSec);
      if (!ipRl.allowed) return rateLimited(c, ipRl.retryAfter, "You have reached today's limit of 5 built datasets. Try again tomorrow.");
      const globalRl = await takeSlot(c.env.DB, 'scenarios:global', 'all', SCENARIO_GLOBAL.limit, SCENARIO_GLOBAL.windowSec);
      if (!globalRl.allowed) return rateLimited(c, globalRl.retryAfter, "Today's demo dataset limit has been reached. Try again tomorrow.");
      const body = await c.req.json<{ prompt?: string }>().catch(() => ({} as { prompt?: string }));
      return c.json(await buildScenario(c.env, c.get('orgId'), body.prompt ?? ''));
    });

    app.post('/api/demo/reset', async (c) => {
      const rl = await takeSlot(c.env.DB, 'demo_reset:ip', await ipKey(c.req.raw), DEMO_RESET.limit, DEMO_RESET.windowSec);
      if (!rl.allowed) {
        const mins = Math.max(1, Math.ceil(rl.retryAfter / 60));
        return rateLimited(c, rl.retryAfter, `The demo was just reset. Try again in ${mins} ${mins === 1 ? 'minute' : 'minutes'}.`);
      }
      const t0 = Date.now();
      await resetDemo(c.env);
      const counts = (await c.env.DB.prepare(`SELECT (SELECT COUNT(*) FROM kids WHERE org_id=1) kids, (SELECT COUNT(*) FROM families WHERE org_id=1) families, (SELECT COUNT(*) FROM sessions WHERE org_id=1) sessions, (SELECT COUNT(*) FROM attendance WHERE org_id=1) attendance, (SELECT COUNT(*) FROM hours WHERE org_id=1) hours, (SELECT COUNT(*) FROM signups WHERE org_id=1) signups`).first()) as Record<string, number>;
      return c.json({ ok: true, ms: Date.now() - t0, seeded: counts });
    });

    app.get('/api/demo/status', async (c) => {
      const r = (await c.env.DB.prepare(`SELECT changed_at, datetime(changed_at, '+1 hour') resets_at FROM demo_state WHERE id = 1`).first()) as { changed_at: string | null; resets_at: string | null } | null;
      return c.json({ changed_at: r?.changed_at ?? null, resets_at: r?.resets_at ?? null });
    });
  }

  /* ---------- About & health ---------- */
  app.get('/api/about', async (c) => {
    const orgId = c.get('orgId');
    const org = await orgLib.getOrg(c.env, orgId);
    const privKidClause = allowPrivate(c, mode) ? '' : ` AND ${notPrivateKidSql('k')}`;
    const ai = (await c.env.DB.prepare(`SELECT COUNT(*) n, COALESCE(SUM(cost_usd),0) usd FROM ai_calls WHERE org_id=?`).bind(orgId).first()) as Record<string, number> | null;
    const counts = (await c.env.DB.prepare(`SELECT
      (SELECT COUNT(*) FROM kids k WHERE k.org_id=?${privKidClause}) kids,
      (SELECT COUNT(*) FROM families WHERE org_id=?) families,
      (SELECT COUNT(*) FROM mentors WHERE org_id=?) mentors,
      (SELECT COUNT(*) FROM sessions WHERE org_id=?) sessions,
      (SELECT COUNT(*) FROM attendance WHERE org_id=?) attendance_lines,
      (SELECT COUNT(*) FROM aliases WHERE org_id=?) spellings,
      (SELECT COUNT(*) FROM messages WHERE org_id=?) messages`).bind(orgId, orgId, orgId, orgId, orgId, orgId, orgId).first()) as Record<string, number>;
    return c.json({ models: { vision: c.env.VISION_MODEL, vision_fallback: c.env.VISION_FALLBACK_MODEL, decisions: c.env.DECISIONS_MODEL, drafting: c.env.DRAFT_MODEL }, ai_gateway: c.env.AI_GATEWAY_ID, ai_spend_usd: Math.round((ai?.usd ?? 0) * 10000) / 10000, ai_calls: ai?.n ?? 0, counts, today: todayISO(c.env, org.time_zone), repo: 'https://github.com/TheAIMogul/AttendClear' });
  });
  app.get('/api/health', (c) => c.json({ ok: true, mode, today: todayISO(c.env) }));
  app.all('/api/*', (c) => c.json({ error: { code: 'not_found', message: 'No such endpoint.' } }, 404));

  /* ---------- Public RFC 8058 One-Click Unsubscribe (GET confirms, POST mutates) ---------- */
  app.get('/unsubscribe/:token', async (c) => {
    const token = c.req.param('token');
    const info = await emailMsg.lookupUnsubscribeToken(c.env, token);
    return c.html(emailMsg.renderUnsubscribeConfirmHtml(token, info.ok, info.orgName, info.alreadyUnsubscribed), info.ok ? 200 : 404);
  });
  app.post('/unsubscribe/:token', async (c) => {
    const res = await emailMsg.handleUnsubscribe(c.env, c.req.param('token'));
    const accept = c.req.header('accept') || '';
    if (accept.includes('text/html')) {
      return c.html(emailMsg.renderUnsubscribeHtml(res.ok, res.orgName), res.ok ? 200 : 404);
    }
    return c.json({ ok: res.ok }, res.ok ? 200 : 404);
  });

  return app;
}

const demoApp = createApp('demo');
const productApp = createApp('product');

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const res = await (isDemo(env) ? demoApp : productApp).fetch(request, env, ctx);
    return applySecurityHeaders(res, request.url);
  },
  async queue(batch: MessageBatch<emailMsg.OutboundEmailJob>, env: Env) {
    await emailMsg.processOutboundBatch(batch, env);
  },
  async email(message: ForwardableEmailMessage, env: Env) {
    await emailMsg.handleInboundEmail(message, env);
  },
  async scheduled(e: ScheduledController, env: Env, ctx: ExecutionContext) {
    // Demo mode: 5-min auto-reset + daily 6am Miami refresh
    if (isDemo(env)) {
      if (e.cron !== '0 11 * * *') {
        ctx.waitUntil((async () => {
          const due = await env.DB.prepare(`SELECT 1 FROM demo_state WHERE id = 1 AND changed_at IS NOT NULL AND changed_at <= datetime('now', ?)`).bind(RESET_AFTER).first();
          if (due) await resetDemo(env);
        })());
        return;
      }
      ctx.waitUntil((async () => {
        await pruneRateLimits(env.DB);
        await messaging.nudgeStale(env, auth.DEMO_ORG_ID);
        const ids = ((await env.DB.prepare(`SELECT k.id FROM kids k WHERE k.org_id=? AND k.status!='exited' AND ${notPrivateKidSql('k')}`).bind(auth.DEMO_ORG_ID).all()).results as { id: number }[]).map((r) => r.id);
        if (ids.length) await refreshFollowups(env, auth.DEMO_ORG_ID, ids, { draft: true });
      })());
      return;
    }

    // Product mode (hourly cron): prune daily at 11:00 UTC and refresh each org at 6am in its own time zone
    ctx.waitUntil((async () => {
      const now = new Date();
      if (now.getUTCHours() === 11) {
        await pruneRateLimits(env.DB);
        await auth.pruneAuth(env.DB);
        await backup.runNightlyBackups(env);
      }
      const orgs = (await env.DB.prepare(`SELECT id, time_zone FROM organizations`).all()).results as { id: number; time_zone: string | null }[];
      for (const org of orgs) {
        if (localHour(org.time_zone || 'America/New_York', now) !== 6) continue;
        await messaging.nudgeStale(env, org.id);
        const ids = ((await env.DB.prepare(`SELECT k.id FROM kids k WHERE k.org_id=? AND k.status!='exited' AND ${notPrivateKidSql('k')}`).bind(org.id).all()).results as { id: number }[]).map((r) => r.id);
        if (ids.length) await refreshFollowups(env, org.id, ids, { draft: true });
      }
    })());
  },
} satisfies ExportedHandler<Env, emailMsg.OutboundEmailJob>;
