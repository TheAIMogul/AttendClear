import { createExecutionContext, createMessageBatch, getQueueResult, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import type { FamilyDetail, FollowupItem } from '../shared/types';
import worker from '../worker/index';
import { hashToken, randomToken, SESSION_COOKIE, SESSION_TTL_SEC } from '../worker/lib/auth';
import type { OutboundEmailJob } from '../worker/lib/email-messaging';
import type { Env } from '../worker/lib/util';

const baseEnv = env as unknown as Env;

async function callProduct(
  path: string,
  opts: { method?: string; body?: unknown; cookie?: string; envOverride?: Partial<Env> } = {},
) {
  const method = (opts.method || 'GET').toUpperCase();
  const headers = new Headers();
  let payload = opts.body;
  if (path.startsWith('/api/') && method !== 'GET' && method !== 'HEAD') {
    headers.set('Origin', 'https://staging.attendclear.com');
    if (payload === undefined && method !== 'DELETE') payload = {};
  }
  if (payload !== undefined) headers.set('Content-Type', 'application/json');
  if (opts.cookie) headers.set('Cookie', `${SESSION_COOKIE}=${opts.cookie}`);
  const req = new Request(`https://staging.attendclear.com${path}`, {
    method,
    headers,
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, { ...baseEnv, APP_MODE: 'product', ...opts.envOverride } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function seedOrgFollowup(opts: { slug: string; orgName: string; email?: string | null; unsubscribed?: boolean }) {
  const now = Math.floor(Date.now() / 1000);
  const org = await baseEnv.DB.prepare(
    `INSERT INTO organizations (slug, name, setup_completed_at) VALUES (?, ?, datetime('now'))`,
  ).bind(opts.slug, opts.orgName).run();
  const orgId = Number(org.meta.last_row_id);

  const user = await baseEnv.DB.prepare(`INSERT INTO users (email, name) VALUES (?, ?)`).bind(`staff-${opts.slug}@example.test`, 'Elena').run();
  const userId = Number(user.meta.last_row_id);
  await baseEnv.DB.prepare(`INSERT INTO memberships (user_id, org_id, role) VALUES (?, ?, 'owner')`).bind(userId, orgId).run();
  const raw = randomToken();
  await baseEnv.DB.prepare(
    `INSERT INTO sessions_auth (token_hash, user_id, org_id, expires_at, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(await hashToken(raw), userId, orgId, now + SESSION_TTL_SEC, now, now).run();

  const fam = await baseEnv.DB.prepare(
    `INSERT INTO families (org_id, household_name, primary_contact_name, relationship, phone, email, email_unsubscribed_at, language, created_from)
     VALUES (?, 'Vega', 'Carmen Vega', 'Mom', '305-555-0190', ?, ?, 'es', 'staff')`,
  ).bind(orgId, opts.email === undefined ? 'carmen@vega.test' : opts.email, opts.unsubscribed ? '2026-12-01T10:00:00' : null).run();
  const familyId = Number(fam.meta.last_row_id);

  const kid = await baseEnv.DB.prepare(
    `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, site, enrolled_at, status)
     VALUES (?, ?, 'Mateo', 'Vega', 'Oak MS', '7th', 'Mentoring', 'Oak Center', '2026-09-01', 'active')`,
  ).bind(orgId, familyId).run();
  const kidId = Number(kid.meta.last_row_id);

  const fu = await baseEnv.DB.prepare(
    `INSERT INTO followups (org_id, kid_id, family_id, reason_json, severity, severity_score, severity_confidence, language, draft_text, facts_json, status, first_miss_at, created_at)
     VALUES (?, ?, ?, '{"missed":["2026-12-03","2026-12-10"]}', 'call', 2.1, 0.9, 'es', 'Hola Sra. Vega, le escribe Elena de Beacon Youth. Mateo faltó a las últimas dos sesiones. Todo bien?', '[]', 'open', '2026-12-03', '2026-12-11T09:00:00')`,
  ).bind(orgId, kidId, familyId).run();
  const followupId = Number(fu.meta.last_row_id);

  return { orgId, familyId, kidId, followupId, cookie: raw };
}

describe('M6 email messaging: Queues, Email Service, unsubscribe, consent, and inbound replies', () => {
  it('enqueues email, delivers via Queue consumer with RFC 8058 headers, and blocks sms/whatsapp in product mode', async () => {
    const { orgId, familyId, followupId, cookie } = await seedOrgFollowup({ slug: 'email-send-org', orgName: 'Beacon Youth' });

    // SMS/WhatsApp rejected cleanly in product mode
    const smsRes = await callProduct(`/api/followups/${followupId}/send`, {
      method: 'POST',
      cookie,
      body: { channel: 'sms' },
    });
    expect(smsRes.status).toBe(400);
    const smsErr = (await smsRes.json()) as { error: { code: string } };
    expect(smsErr.error.code).toBe('channel_coming_soon');

    // Enqueue email via captured mock queue
    const enqueued: OutboundEmailJob[] = [];
    const mockQueue = {
      send: vi.fn(async (job: OutboundEmailJob) => { enqueued.push(job); }),
    } as unknown as Queue;

    const sendRes = await callProduct(`/api/followups/${followupId}/send`, {
      method: 'POST',
      cookie,
      body: { channel: 'email' },
      envOverride: { OUTBOUND_QUEUE: mockQueue },
    });
    expect(sendRes.status).toBe(200);
    const fuItem = (await sendRes.json()) as FollowupItem;
    expect(fuItem.status).toBe('sent');
    expect(fuItem.messages.length).toBe(1);
    expect(fuItem.messages[0].channel).toBe('email');
    expect(fuItem.messages[0].status).toBe('queued');
    expect(enqueued.length).toBe(1);

    // Run Queue consumer with mocked Cloudflare Email Service binding
    const sentPayloads: any[] = [];
    const mockEmail = {
      send: vi.fn(async (payload: any) => {
        sentPayloads.push(payload);
        return { messageId: '<msg-cf-12345@attendclear.com>' };
      }),
    } as unknown as SendEmail;

    const batch = createMessageBatch('attendclear-outbound-staging', [
      { id: 'q-msg-1', timestamp: new Date(), attempts: 1, body: enqueued[0] },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(batch as unknown as MessageBatch<OutboundEmailJob>, { ...baseEnv, APP_MODE: 'product', EMAIL: mockEmail } as Env);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks).toContain('q-msg-1');
    expect(result.retryMessages).toHaveLength(0);

    // Verify exact Cloudflare Email Service payload + RFC 8058 List-Unsubscribe headers
    expect(sentPayloads).toHaveLength(1);
    const p = sentPayloads[0];
    expect(p.from).toEqual({ email: 'hello@attendclear.com', name: 'Beacon Youth' });
    expect(p.to).toBe('carmen@vega.test');
    expect(p.replyTo.email).toMatch(/^f-[a-f0-9]+@reply\.attendclear\.com$/);
    expect(p.replyTo.name).toBe('Beacon Youth');
    expect(p.text).toContain('Unsubscribe'.toLowerCase().replace('unsubscribe', 'stop receiving'));
    expect(p.html).toContain('Unsubscribe from these emails');
    expect(p.headers['List-Unsubscribe']).toMatch(/^<https:\/\/staging\.attendclear\.com\/unsubscribe\/[A-Za-z0-9_-]+>$/);
    expect(p.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');

    // Verify DB message updated to sent with provider_message_id
    const dbMsg = await baseEnv.DB.prepare(`SELECT status, provider_message_id FROM messages WHERE org_id=? AND id=?`)
      .bind(orgId, enqueued[0].messageId).first<{ status: string; provider_message_id: string }>();
    expect(dbMsg?.status).toBe('sent');
    expect(dbMsg?.provider_message_id).toBe('<msg-cf-12345@attendclear.com>');

    // Verify family has an unsubscribe_token generated
    const fam = await baseEnv.DB.prepare(`SELECT unsubscribe_token FROM families WHERE id=?`).bind(familyId).first<{ unsubscribe_token: string }>();
    expect(fam?.unsubscribe_token).toBeTruthy();
  });

  it('retries transient Email Service errors and marks E_RECIPIENT_SUPPRESSED as bounced', async () => {
    const { orgId, followupId, cookie } = await seedOrgFollowup({ slug: 'email-err-org', orgName: 'Harbor Youth' });
    const enqueued: OutboundEmailJob[] = [];
    const mockQueue = { send: vi.fn(async (job: OutboundEmailJob) => { enqueued.push(job); }) } as unknown as Queue;

    const sendRes = await callProduct(`/api/followups/${followupId}/send`, {
      method: 'POST',
      cookie,
      body: { channel: 'email' },
      envOverride: { OUTBOUND_QUEUE: mockQueue },
    });
    expect(sendRes.status).toBe(200);

    // 1) Transient rate limit -> msg.retry()
    const transientEmail = {
      send: vi.fn(async () => {
        const err = new Error('Rate limit exceeded') as Error & { code: string };
        err.code = 'E_RATE_LIMIT_EXCEEDED';
        throw err;
      }),
    } as unknown as SendEmail;
    const b1 = createMessageBatch('attendclear-outbound-staging', [
      { id: 'q-retry-1', timestamp: new Date(), attempts: 1, body: enqueued[0] },
    ]);
    const ctx1 = createExecutionContext();
    await worker.queue(b1 as unknown as MessageBatch<OutboundEmailJob>, { ...baseEnv, APP_MODE: 'product', EMAIL: transientEmail } as Env);
    const r1 = await getQueueResult(b1, ctx1);
    expect(r1.retryMessages.map((m) => m.msgId)).toContain('q-retry-1');
    expect(r1.explicitAcks).toHaveLength(0);

    // 2) Permanent E_RECIPIENT_SUPPRESSED -> status='bounced' and msg.ack()
    const bouncedEmail = {
      send: vi.fn(async () => {
        const err = new Error('Recipient suppressed') as Error & { code: string };
        err.code = 'E_RECIPIENT_SUPPRESSED';
        throw err;
      }),
    } as unknown as SendEmail;
    const b2 = createMessageBatch('attendclear-outbound-staging', [
      { id: 'q-bounce-1', timestamp: new Date(), attempts: 2, body: enqueued[0] },
    ]);
    const ctx2 = createExecutionContext();
    await worker.queue(b2 as unknown as MessageBatch<OutboundEmailJob>, { ...baseEnv, APP_MODE: 'product', EMAIL: bouncedEmail } as Env);
    const r2 = await getQueueResult(b2, ctx2);
    expect(r2.explicitAcks).toContain('q-bounce-1');

    const dbMsg = await baseEnv.DB.prepare(`SELECT status, error_code FROM messages WHERE org_id=? AND id=?`)
      .bind(orgId, enqueued[0].messageId).first<{ status: string; error_code: string }>();
    expect(dbMsg?.status).toBe('bounced');
    expect(dbMsg?.error_code).toBe('E_RECIPIENT_SUPPRESSED');
  });

  it('handles GET/POST /unsubscribe/:token, blocks future sends (API & Queue), and records consent', async () => {
    const { orgId, familyId, followupId, cookie } = await seedOrgFollowup({ slug: 'unsub-org', orgName: 'Sunrise Youth' });
    const enqueued: OutboundEmailJob[] = [];
    const mockQueue = { send: vi.fn(async (job: OutboundEmailJob) => { enqueued.push(job); }) } as unknown as Queue;

    // Enqueue email (creates unsubscribe_token on family)
    const sendRes = await callProduct(`/api/followups/${followupId}/send`, {
      method: 'POST',
      cookie,
      body: { channel: 'email' },
      envOverride: { OUTBOUND_QUEUE: mockQueue },
    });
    expect(sendRes.status).toBe(200);
    const famRow = await baseEnv.DB.prepare(`SELECT unsubscribe_token FROM families WHERE id=?`).bind(familyId).first<{ unsubscribe_token: string }>();
    const token = famRow!.unsubscribe_token;

    // Human GET /unsubscribe/:token renders confirmation page WITHOUT mutating consent
    const getConfirm = await callProduct(`/unsubscribe/${token}`);
    expect(getConfirm.status).toBe(200);
    const confirmHtml = await getConfirm.text();
    expect(confirmHtml).toContain('Unsubscribe from emails');
    expect(confirmHtml).toContain(`action="/unsubscribe/${token}"`);
    const beforePost = await baseEnv.DB.prepare(`SELECT email_unsubscribed_at FROM families WHERE id=?`).bind(familyId).first<{ email_unsubscribed_at: string | null }>();
    expect(beforePost?.email_unsubscribed_at).toBeNull();

    // RFC 8058 one-click POST /unsubscribe/:token (no auth required!)
    const postUnsub = await callProduct(`/unsubscribe/${token}`, { method: 'POST' });
    expect(postUnsub.status).toBe(200);
    expect(await postUnsub.json()).toEqual({ ok: true });

    // Human GET /unsubscribe/:token after POST shows already unsubscribed (idempotent, no auth)
    const getUnsub = await callProduct(`/unsubscribe/${token}`);
    expect(getUnsub.status).toBe(200);
    const html = await getUnsub.text();
    expect(html).toContain('You are already unsubscribed');
    expect(html).toContain('Sunrise Youth');

    // Queued job now sees family unsubscribed -> marks 'suppressed', acks, NEVER calls EMAIL.send!
    const sendSpy = vi.fn();
    const batch = createMessageBatch('attendclear-outbound-staging', [
      { id: 'q-suppressed', timestamp: new Date(), attempts: 1, body: enqueued[0] },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(batch as unknown as MessageBatch<OutboundEmailJob>, { ...baseEnv, APP_MODE: 'product', EMAIL: { send: sendSpy } as unknown as SendEmail } as Env);
    const res = await getQueueResult(batch, ctx);
    expect(res.explicitAcks).toContain('q-suppressed');
    expect(sendSpy).not.toHaveBeenCalled();

    const dbMsg = await baseEnv.DB.prepare(`SELECT status FROM messages WHERE id=?`).bind(enqueued[0].messageId).first<{ status: string }>();
    expect(dbMsg?.status).toBe('suppressed');

    // Re-open followup and try sending again -> API blocks with 400 unsubscribed
    await baseEnv.DB.prepare(`UPDATE followups SET status='open' WHERE id=? AND org_id=?`).bind(followupId, orgId).run();
    const blocked = await callProduct(`/api/followups/${followupId}/send`, { method: 'POST', cookie, body: { channel: 'email' } });
    expect(blocked.status).toBe(400);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe('unsubscribed');

    // Record explicit consent via POST /api/families/:id/consent
    const consentRes = await callProduct(`/api/families/${familyId}/consent`, {
      method: 'POST',
      cookie,
      body: { consent: true, method: 'written_form' },
    });
    expect(consentRes.status).toBe(200);
    const updatedFam = (await consentRes.json()) as FamilyDetail;
    expect(updatedFam.email_consent_at).toBeTruthy();
    expect(updatedFam.email_consent_method).toBe('written_form');
    expect(updatedFam.email_consent_by).toBe('Elena');
    expect(updatedFam.email_unsubscribed_at).toBeNull();
  });

  it('routes inbound parent email replies to family thread and rejects unknown tokens', async () => {
    const { orgId, familyId, followupId, cookie } = await seedOrgFollowup({ slug: 'inbound-org', orgName: 'Riverfront Youth' });
    const enqueued: OutboundEmailJob[] = [];
    const mockQueue = { send: vi.fn(async (job: OutboundEmailJob) => { enqueued.push(job); }) } as unknown as Queue;

    await callProduct(`/api/followups/${followupId}/send`, {
      method: 'POST',
      cookie,
      body: { channel: 'email' },
      envOverride: { OUTBOUND_QUEUE: mockQueue },
    });

    const routeRow = await baseEnv.DB.prepare(`SELECT token FROM email_reply_routes WHERE org_id=? AND followup_id=?`)
      .bind(orgId, followupId).first<{ token: string }>();
    expect(routeRow?.token).toBeTruthy();

    // 1) Valid inbound reply from parent to f-<token>@reply.attendclear.com
    const rawRfc5322 = [
      'From: Carmen Vega <carmen@vega.test>',
      `To: f-${routeRow!.token}@reply.attendclear.com`,
      'Subject: Re: Seguimiento de Mateo de parte de Riverfront Youth',
      'Message-ID: <parent-reply-001@vega.test>',
      'Content-Type: text/plain; charset="utf-8"',
      '',
      'Hola Elena, Mateo tuvo fiebre esta semana pero regresa el miercoles.',
      '',
      'On Thu, Dec 11, 2026 at 9:00 AM Riverfront Youth wrote:',
      '> Hola Sra. Vega, le escribe Elena...',
    ].join('\r\n');

    const rejectSpy = vi.fn();
    const inboundMsg = {
      from: 'carmen@vega.test',
      to: `f-${routeRow!.token}@reply.attendclear.com`,
      headers: new Headers(),
      raw: new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode(rawRfc5322)); c.close(); },
      }),
      rawSize: rawRfc5322.length,
      setReject: rejectSpy,
      forward: vi.fn(),
      reply: vi.fn(),
    } as unknown as ForwardableEmailMessage;

    await worker.email(inboundMsg, { ...baseEnv, APP_MODE: 'product' } as Env);
    expect(rejectSpy).not.toHaveBeenCalled();

    // Verify followup flipped to 'replied', inbound message recorded with quoted text stripped, and contact added
    const fuRes = await callProduct(`/api/followups/${followupId}`, { cookie });
    const fuAfter = (await fuRes.json()) as FollowupItem;
    expect(fuAfter.status).toBe('replied');
    const inMsg = fuAfter.messages.find((m) => m.direction === 'in');
    expect(inMsg?.channel).toBe('email');
    expect(inMsg?.body).toBe('Hola Elena, Mateo tuvo fiebre esta semana pero regresa el miercoles.');

    const contact = await baseEnv.DB.prepare(`SELECT kind, body FROM contacts WHERE org_id=? AND family_id=? ORDER BY id DESC LIMIT 1`)
      .bind(orgId, familyId).first<{ kind: string; body: string }>();
    expect(contact?.kind).toBe('reply');
    expect(contact?.body).toContain('tuvo fiebre');

    // 2) Unknown token -> calls message.setReject('Unknown recipient')
    const badRejectSpy = vi.fn();
    const badMsg = {
      from: 'stranger@example.com',
      to: 'f-nonexistenttoken999@reply.attendclear.com',
      headers: new Headers(),
      raw: new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode('From: stranger@example.com\r\nSubject: Hi\r\n\r\nHello')); c.close(); },
      }),
      rawSize: 48,
      setReject: badRejectSpy,
      forward: vi.fn(),
      reply: vi.fn(),
    } as unknown as ForwardableEmailMessage;
    await worker.email(badMsg, { ...baseEnv, APP_MODE: 'product' } as Env);
    expect(badRejectSpy).toHaveBeenCalledWith('Unknown recipient');
  });
});
