// M6: Outbound family emails via Cloudflare Queues + Cloudflare Email Service,
// RFC 8058 one-click unsubscribe, family consent tracking, and inbound parent replies via Email Routing + PostalMime.
import PostalMime from 'postal-mime';
import type { FamilyDetail, Lang } from '../../shared/types';
import { getOrg } from './org';
import { isFamilyPrivateOnly } from './privacy';
import { type Env, HttpError, isDemo, nowISO } from './util';
import { familyDetail } from './views';

type Row = Record<string, any>;

export interface OutboundEmailJob {
  type: 'followup_email';
  orgId: number;
  messageId: number;
  followupId: number;
  familyId: number;
  origin: string;
}

const TRANSIENT_EMAIL_CODES = new Set([
  'E_RATE_LIMIT_EXCEEDED',
  'E_INTERNAL_SERVER_ERROR',
  'E_EMAIL_SENDING_NOT_READY',
]);

function randomUrlToken(byteLen = 24): string {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function randomHexToken(byteLen = 12): string {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c));
}

function emailSubject(lang: Lang, kidFirst: string, orgName: string): string {
  if (lang === 'es') return `Seguimiento de ${kidFirst} de parte de ${orgName}`;
  if (lang === 'ht') return `Swivi pou ${kidFirst} nan ${orgName}`;
  return `Checking in about ${kidFirst} from ${orgName}`;
}

export async function ensureUnsubscribeToken(env: Env, orgId: number, familyId: number): Promise<string> {
  const row = await env.DB.prepare(`SELECT unsubscribe_token FROM families WHERE id=? AND org_id=?`)
    .bind(familyId, orgId).first<{ unsubscribe_token: string | null }>();
  if (row?.unsubscribe_token) return row.unsubscribe_token;
  const token = randomUrlToken(24);
  await env.DB.prepare(`UPDATE families SET unsubscribe_token=? WHERE id=? AND org_id=?`).bind(token, familyId, orgId).run();
  return token;
}

export async function enqueueFollowupEmail(env: Env, orgId: number, followupId: number, origin: string): Promise<number> {
  const org = await getOrg(env, orgId);
  const fu = await env.DB.prepare(
    `SELECT fu.*, f.email, f.email_unsubscribed_at, f.primary_contact_name, f.language AS flang, k.first_name
     FROM followups fu
     JOIN families f ON f.id=fu.family_id AND f.org_id=fu.org_id
     JOIN kids k ON k.id=fu.kid_id AND k.org_id=fu.org_id
     WHERE fu.id=? AND fu.org_id=?`,
  ).bind(followupId, orgId).first<Row>();
  if (!fu) throw new HttpError(404, 'no_followup', 'That follow-up does not exist.');
  const toEmail = String(fu.email || '').trim().toLowerCase();
  if (!toEmail) throw new HttpError(400, 'no_email', 'This family does not have an email address on file. Call them or add an email first.');
  if (fu.email_unsubscribed_at) throw new HttpError(400, 'unsubscribed', 'This family has unsubscribed from emails. Call them instead.');
  if (!String(fu.draft_text || '').trim()) throw new HttpError(400, 'no_draft', 'There is no message to send yet.');
  if (fu.status === 'sent' || fu.status === 'replied') throw new HttpError(409, 'already_sent', 'This message was already sent.');

  await ensureUnsubscribeToken(env, orgId, fu.family_id);

  const now = nowISO(env, org.time_zone);
  const lang = ((fu.language || fu.flang || 'en') as Lang);
  const subject = emailSubject(lang, fu.first_name, org.name);
  const replyToken = randomHexToken(12);

  const msgIns = await env.DB.prepare(
    `INSERT INTO messages (org_id, followup_id, family_id, channel, direction, to_email, subject, reply_token, body, provider, status, created_at, updated_at)
     VALUES (?, ?, ?, 'email', 'out', ?, ?, ?, ?, 'cloudflare_email', 'queued', ?, ?)`,
  ).bind(orgId, followupId, fu.family_id, toEmail, subject, replyToken, fu.draft_text, now, now).run();
  const messageId = Number(msgIns.meta.last_row_id);

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO email_reply_routes (token, org_id, family_id, followup_id, message_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(replyToken, orgId, fu.family_id, followupId, messageId, now),
    env.DB.prepare(
      `INSERT INTO message_events (org_id, message_id, status, payload, at) VALUES (?, ?, 'queued', '{}', ?)`,
    ).bind(orgId, messageId, now),
    env.DB.prepare(
      `UPDATE followups SET status='sent', sent_at=?, updated_at=? WHERE id=? AND org_id=?`,
    ).bind(now, now, followupId, orgId),
    env.DB.prepare(
      `INSERT INTO activity (org_id, kind, text, bold, link, at) VALUES (?, 'send', ?, ?, ?, ?)`,
    ).bind(orgId, `Sent ${fu.first_name}'s family an email`, `${fu.first_name}'s family`, `/calls/${followupId}`, now),
  ]);

  const job: OutboundEmailJob = {
    type: 'followup_email',
    orgId,
    messageId,
    followupId,
    familyId: fu.family_id,
    origin,
  };

  if (env.OUTBOUND_QUEUE) {
    await env.OUTBOUND_QUEUE.send(job);
  } else {
    await deliverOutboundJob(job, env);
  }

  return messageId;
}

export async function deliverOutboundJob(job: OutboundEmailJob, env: Env): Promise<'ack' | 'retry'> {
  if (job.type !== 'followup_email') return 'ack';
  const org = await getOrg(env, job.orgId);
  const now = nowISO(env, org.time_zone);

  const msg = await env.DB.prepare(
    `SELECT id, family_id, followup_id, to_email, subject, reply_token, body, status FROM messages WHERE id=? AND org_id=?`,
  ).bind(job.messageId, job.orgId).first<Row>();
  if (!msg || msg.status === 'sent' || msg.status === 'suppressed') return 'ack';

  const fam = await env.DB.prepare(
    `SELECT id, email, email_unsubscribed_at, unsubscribe_token FROM families WHERE id=? AND org_id=?`,
  ).bind(job.familyId, job.orgId).first<Row>();
  if (!fam) return 'ack';

  // Re-check unsubscribe state right before delivery
  if (fam.email_unsubscribed_at) {
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE messages SET status='suppressed', error_code='unsubscribed', error_message='Family unsubscribed before delivery.', updated_at=? WHERE id=? AND org_id=?`,
      ).bind(now, msg.id, job.orgId),
      env.DB.prepare(
        `INSERT INTO message_events (org_id, message_id, status, payload, at) VALUES (?, ?, 'suppressed', ?, ?)`,
      ).bind(job.orgId, msg.id, JSON.stringify({ reason: 'unsubscribed' }), now),
    ]);
    return 'ack';
  }

  const toEmail = String(msg.to_email || fam.email || '').trim().toLowerCase();
  if (!toEmail) {
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE messages SET status='failed', error_code='no_email', error_message='Missing recipient email address.', updated_at=? WHERE id=? AND org_id=?`,
      ).bind(now, msg.id, job.orgId),
      env.DB.prepare(
        `INSERT INTO message_events (org_id, message_id, status, payload, at) VALUES (?, ?, 'failed', ?, ?)`,
      ).bind(job.orgId, msg.id, JSON.stringify({ code: 'no_email' }), now),
    ]);
    return 'ack';
  }

  const unsubToken = fam.unsubscribe_token || (await ensureUnsubscribeToken(env, job.orgId, fam.id));
  const safeOrigin = job.origin.startsWith('https://') ? job.origin : 'https://attendclear.com';
  const unsubUrl = `${safeOrigin}/unsubscribe/${unsubToken}`;
  const fromEmail = env.EMAIL_FROM || 'hello@attendclear.com';
  const replyDomain = env.EMAIL_REPLY_DOMAIN || 'reply.attendclear.com';
  const replyToEmail = `f-${msg.reply_token}@${replyDomain}`;

  const bodyText = String(msg.body || '').trim();
  const text = `${bodyText}\n\nReply directly to this email to reach ${org.name}.\n\nTo stop receiving emails from ${org.name}, visit: ${unsubUrl}`;
  const htmlBody = bodyText
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.55;color:#111111;">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('');
  const html = `<!doctype html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f6f7fb;padding:24px;margin:0;">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:16px;padding:28px;">
      <p style="margin:0 0 16px;font-size:13px;font-weight:600;color:#6b7280;letter-spacing:0.01em;">${escapeHtml(org.name)}</p>
      ${htmlBody}
      <hr style="border:none;border-top:1px solid #eef0f4;margin:24px 0 16px;">
      <p style="margin:0;font-size:12px;line-height:1.5;color:#6b7280;">
        Reply directly to this email to reach ${escapeHtml(org.name)}.
        <br>
        <a href="${escapeHtml(unsubUrl)}" style="color:#4D6BFE;text-decoration:underline;">Unsubscribe from these emails</a>
      </p>
    </div>
  </body></html>`;

  if (!env.EMAIL) {
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE messages SET status='failed', error_code='no_binding', error_message='Email service is not configured.', updated_at=? WHERE id=? AND org_id=?`,
      ).bind(now, msg.id, job.orgId),
      env.DB.prepare(
        `INSERT INTO message_events (org_id, message_id, status, payload, at) VALUES (?, ?, 'failed', ?, ?)`,
      ).bind(job.orgId, msg.id, JSON.stringify({ code: 'no_binding' }), now),
    ]);
    return 'ack';
  }

  try {
    const res = await env.EMAIL.send({
      from: { email: fromEmail, name: org.name },
      to: toEmail,
      replyTo: { email: replyToEmail, name: org.name },
      subject: msg.subject || `Message from ${org.name}`,
      text,
      html,
      headers: {
        'List-Unsubscribe': `<${unsubUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    });
    const providerId = (res as { messageId?: string } | null)?.messageId ?? null;
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE messages SET status='sent', provider_message_id=?, error_code=NULL, error_message=NULL, updated_at=? WHERE id=? AND org_id=?`,
      ).bind(providerId, now, msg.id, job.orgId),
      env.DB.prepare(
        `INSERT INTO message_events (org_id, message_id, status, payload, at) VALUES (?, ?, 'sent', ?, ?)`,
      ).bind(job.orgId, msg.id, JSON.stringify({ messageId: providerId }), now),
    ]);
    return 'ack';
  } catch (err) {
    const code = String((err as { code?: string })?.code || 'E_SEND_ERROR');
    const detail = err instanceof Error ? err.message : 'Could not deliver email.';
    if (TRANSIENT_EMAIL_CODES.has(code)) {
      await env.DB.prepare(
        `INSERT INTO message_events (org_id, message_id, status, payload, at) VALUES (?, ?, 'failed', ?, ?)`,
      ).bind(job.orgId, msg.id, JSON.stringify({ code, message: detail, retrying: true }), now).run();
      return 'retry';
    }
    const finalStatus = code === 'E_RECIPIENT_SUPPRESSED' ? 'bounced' : 'failed';
    const userMessage = code === 'E_RECIPIENT_SUPPRESSED'
      ? 'This email address bounced or is suppressed. Call the family instead.'
      : detail.slice(0, 240);
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE messages SET status=?, error_code=?, error_message=?, updated_at=? WHERE id=? AND org_id=?`,
      ).bind(finalStatus, code, userMessage, now, msg.id, job.orgId),
      env.DB.prepare(
        `INSERT INTO message_events (org_id, message_id, status, payload, at) VALUES (?, ?, ?, ?, ?)`,
      ).bind(job.orgId, msg.id, finalStatus, JSON.stringify({ code, message: userMessage }), now),
    ]);
    return 'ack';
  }
}

export async function processOutboundBatch(batch: MessageBatch<OutboundEmailJob>, env: Env): Promise<void> {
  for (const m of batch.messages) {
    try {
      const outcome = await deliverOutboundJob(m.body, env);
      if (outcome === 'retry') m.retry({ delaySeconds: 60 });
      else m.ack();
    } catch (err) {
      console.error('queue delivery unexpected error', err);
      m.retry({ delaySeconds: 60 });
    }
  }
}

export async function lookupUnsubscribeToken(
  env: Env,
  token: string,
): Promise<{ ok: boolean; orgName: string | null; alreadyUnsubscribed: boolean }> {
  const clean = String(token || '').trim();
  if (!clean) return { ok: false, orgName: null, alreadyUnsubscribed: false };
  const row = await env.DB.prepare(
    `SELECT f.id, f.org_id, f.email_unsubscribed_at, o.name AS org_name
     FROM families f
     JOIN organizations o ON o.id = f.org_id
     WHERE f.unsubscribe_token = ?`,
  ).bind(clean).first<{ id: number; org_id: number; email_unsubscribed_at: string | null; org_name: string }>();
  if (!row) return { ok: false, orgName: null, alreadyUnsubscribed: false };
  return { ok: true, orgName: row.org_name, alreadyUnsubscribed: !!row.email_unsubscribed_at };
}

export async function handleUnsubscribe(env: Env, token: string): Promise<{ ok: boolean; orgName: string | null }> {
  const clean = String(token || '').trim();
  if (!clean) return { ok: false, orgName: null };
  const row = await env.DB.prepare(
    `SELECT f.id, f.org_id, o.name AS org_name
     FROM families f
     JOIN organizations o ON o.id = f.org_id
     WHERE f.unsubscribe_token = ?`,
  ).bind(clean).first<{ id: number; org_id: number; org_name: string }>();
  if (!row) return { ok: false, orgName: null };
  await env.DB.prepare(
    `UPDATE families SET email_unsubscribed_at = COALESCE(email_unsubscribed_at, datetime('now')) WHERE id = ? AND org_id = ?`,
  ).bind(row.id, row.org_id).run();
  return { ok: true, orgName: row.org_name };
}

export function renderUnsubscribeConfirmHtml(
  token: string,
  ok: boolean,
  orgName: string | null,
  alreadyUnsubscribed: boolean,
): string {
  const safeOrg = escapeHtml(orgName || 'this organization');
  const title = !ok
    ? 'Link not recognized'
    : alreadyUnsubscribed
      ? 'You are already unsubscribed'
      : 'Unsubscribe from emails';
  const body = !ok
    ? 'This unsubscribe link is not valid or has already been replaced.'
    : alreadyUnsubscribed
      ? `You are already unsubscribed from program emails from ${safeOrg}. If you change your mind later, let staff know at your next visit.`
      : `Confirm below to stop receiving program emails from ${safeOrg}. You can ask staff to turn emails back on anytime.`;
  const formHtml = ok && !alreadyUnsubscribed
    ? `<form method="POST" action="/unsubscribe/${encodeURIComponent(token)}" style="margin-top:24px;">
        <button type="submit" style="appearance:none;border:none;background:#111111;color:#ffffff;font-size:15px;font-weight:600;padding:13px 24px;border-radius:999px;cursor:pointer;">Unsubscribe from emails</button>
      </form>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${title} | AttendClear</title>
  <style>*{box-sizing:border-box}</style>
</head>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#f6f7fb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#111111;">
  <main style="max-width:460px;width:100%;background:#ffffff;border:1px solid #e5e7eb;border-radius:20px;padding:32px;text-align:center;">
    <h1 style="margin:0 0 12px;font-size:24px;font-weight:700;letter-spacing:-0.02em;">${title}</h1>
    <p style="margin:0;font-size:15px;line-height:1.55;color:#4b5563;">${body}</p>
    ${formHtml}
  </main>
</body>
</html>`;
}

export function renderUnsubscribeHtml(ok: boolean, orgName: string | null): string {
  const title = ok ? 'You are unsubscribed' : 'Link not recognized';
  const body = ok
    ? `You will no longer receive program emails from ${escapeHtml(orgName || 'this organization')}. If you change your mind later, let staff know at your next visit.`
    : 'This unsubscribe link is not valid or has already been replaced.';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${title} | AttendClear</title>
  <style>*{box-sizing:border-box}</style>
</head>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#f6f7fb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#111111;">
  <main style="max-width:460px;width:100%;background:#ffffff;border:1px solid #e5e7eb;border-radius:20px;padding:32px;text-align:center;">
    <h1 style="margin:0 0 12px;font-size:24px;font-weight:700;letter-spacing:-0.02em;">${title}</h1>
    <p style="margin:0;font-size:15px;line-height:1.55;color:#4b5563;">${body}</p>
  </main>
</body>
</html>`;
}

export async function recordConsent(
  env: Env,
  orgId: number,
  familyId: number,
  body: { consent?: boolean; method?: string },
  staffName?: string,
  includePrivate = false,
): Promise<FamilyDetail> {
  const fam = await env.DB.prepare(`SELECT id FROM families WHERE id=? AND org_id=?`).bind(familyId, orgId).first();
  if (!fam) throw new HttpError(404, 'no_family', 'No such family.');
  if (!includePrivate && (await isFamilyPrivateOnly(env, orgId, familyId))) {
    throw new HttpError(404, 'no_family', 'No such family.');
  }
  const org = await getOrg(env, orgId);
  const now = nowISO(env, org.time_zone);
  const actor = staffName?.trim() || (isDemo(env) ? env.STAFF_NAME : 'Staff');
  const method = String(body.method || 'staff_recorded').trim().slice(0, 60);

  if (body.consent === false) {
    await env.DB.prepare(
      `UPDATE families SET email_unsubscribed_at = ? WHERE id = ? AND org_id = ?`,
    ).bind(now, familyId, orgId).run();
  } else {
    await env.DB.prepare(
      `UPDATE families SET email_consent_at = ?, email_consent_method = ?, email_consent_by = ?, email_unsubscribed_at = NULL WHERE id = ? AND org_id = ?`,
    ).bind(now, method, actor, familyId, orgId).run();
  }
  return (await familyDetail(env, orgId, familyId, includePrivate))!;
}

/**
 * Extracts a bare, lowercased email address from either "Name <addr@domain>" or "addr@domain".
 *
 * SECURITY: Because this matches the first `<...>` token, callers MUST ONLY pass the trusted
 * SMTP envelope sender (`message.from` from Cloudflare Email Routing) or our own stored family
 * email — NEVER the attacker-controlled parsed RFC-5322 `From:` header (`parsed.from`), which
 * could contain a spoofed address in a display name or header.
 */
export function extractEmailAddress(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  const angle = s.match(/<([^<>\s]+@[^<>\s]+)>/);
  if (angle) return angle[1].trim().toLowerCase();
  const plain = s.match(/([^\s<>,"']+@[^\s<>,"']+)/);
  return plain ? plain[1].trim().toLowerCase() : '';
}

/** Strips quoted email history so only the parent's new reply text is displayed. */
export function stripQuotedReply(raw: string): string {
  const lines = String(raw || '').replace(/\r/g, '').split('\n');
  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^On .+ wrote:$/i.test(trimmed)) break;
    if (/^-{2,}\s*Original Message\s*-{2,}$/i.test(trimmed)) break;
    if (/^From:\s+/i.test(trimmed) && out.length > 0) break;
    if (trimmed.startsWith('>')) continue;
    out.push(line);
  }
  return out.join('\n').trim() || String(raw || '').trim();
}

export async function handleInboundEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  // Buffer single-use stream once
  const raw = await new Response(message.raw).arrayBuffer();
  const parsed = await PostalMime.parse(raw);

  // 1) Require a valid tokenized recipient f-<token>@reply.attendclear.com
  const toAddr = String(message.to || '').trim();
  const tokenMatch = toAddr.match(/^f-([a-z0-9_-]+)@/i);
  const route = tokenMatch
    ? await env.DB.prepare(
      `SELECT org_id, family_id, followup_id, message_id FROM email_reply_routes WHERE token = ?`,
    ).bind(tokenMatch[1]).first<{ org_id: number; family_id: number; followup_id: number | null; message_id: number | null }>()
    : null;

  if (!route) {
    message.setReject('Unknown recipient');
    return;
  }

  // 2) If token route has no followup_id, resolve via In-Reply-To/References strictly scoped to route.org_id
  let resolvedFollowupId = route.followup_id;
  if (!resolvedFollowupId) {
    const refs = [parsed.inReplyTo, parsed.references]
      .filter(Boolean)
      .join(' ')
      .split(/\s+/)
      .map((s) => s.replace(/^[<]|[>]$/g, '').trim())
      .filter(Boolean);
    for (const refId of refs) {
      const hit = await env.DB.prepare(
        `SELECT followup_id FROM messages WHERE org_id = ? AND family_id = ? AND (provider_message_id = ? OR provider_message_id = ?) LIMIT 1`,
      ).bind(route.org_id, route.family_id, refId, `<${refId}>`).first<{ followup_id: number | null }>();
      if (hit?.followup_id) {
        resolvedFollowupId = hit.followup_id;
        break;
      }
    }
  }

  const org = await getOrg(env, route.org_id);
  const now = nowISO(env, org.time_zone);
  const textRaw = parsed.text || (parsed.html ? parsed.html.replace(/<[^>]+>/g, ' ') : '');
  const cleanBody = stripQuotedReply(textRaw).slice(0, 4000) || '(Empty reply)';

  // 3) Verify sender matches the family's email address on file.
  // SECURITY: Always pass the trusted SMTP envelope sender (message.from), NEVER parsed.from.
  const famRow = await env.DB.prepare(
    `SELECT email, primary_contact_name FROM families WHERE id = ? AND org_id = ?`,
  ).bind(route.family_id, route.org_id).first<{ email: string | null; primary_contact_name: string | null }>();
  const senderEmail = extractEmailAddress(message.from);
  const expectedEmail = extractEmailAddress(famRow?.email || '');
  const verified = senderEmail !== '' && expectedEmail !== '' && senderEmail === expectedEmail;

  const fuRow = resolvedFollowupId
    ? await env.DB.prepare(
      `SELECT fu.id, fu.kid_id, k.first_name, f.primary_contact_name
       FROM followups fu
       JOIN kids k ON k.id=fu.kid_id AND k.org_id=fu.org_id
       JOIN families f ON f.id=fu.family_id AND f.org_id=fu.org_id
       WHERE fu.id=? AND fu.org_id=?`,
    ).bind(resolvedFollowupId, route.org_id).first<Row>()
    : null;

  const msgStatus = verified ? 'received' : 'unverified';
  const msgIns = await env.DB.prepare(
    `INSERT INTO messages (org_id, followup_id, family_id, channel, direction, to_email, subject, body, provider, provider_message_id, status, created_at, updated_at)
     VALUES (?, ?, ?, 'email', 'in', ?, ?, ?, 'cloudflare_email_routing', ?, ?, ?, ?)`,
  ).bind(
    route.org_id,
    resolvedFollowupId,
    route.family_id,
    message.from,
    parsed.subject || null,
    cleanBody,
    parsed.messageId || null,
    msgStatus,
    now,
    now,
  ).run();
  const inboundMsgId = Number(msgIns.meta.last_row_id);

  if (!verified) {
    await env.DB.prepare(
      `INSERT INTO message_events (org_id, message_id, status, payload, at) VALUES (?, ?, 'unverified', ?, ?)`,
    ).bind(
      route.org_id,
      inboundMsgId,
      JSON.stringify({ from: message.from, expected: expectedEmail || null, verified: false, subject: parsed.subject || null }),
      now,
    ).run();
    return;
  }

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO message_events (org_id, message_id, status, payload, at) VALUES (?, ?, 'received', ?, ?)`,
    ).bind(route.org_id, inboundMsgId, JSON.stringify({ from: message.from, subject: parsed.subject || null }), now),
    env.DB.prepare(
      `INSERT INTO contacts (org_id, family_id, kid_id, followup_id, kind, body, happened_at) VALUES (?, ?, ?, ?, 'reply', ?, ?)`,
    ).bind(route.org_id, route.family_id, fuRow?.kid_id ?? null, resolvedFollowupId, cleanBody, now),
  ];

  if (resolvedFollowupId) {
    stmts.push(
      env.DB.prepare(
        `UPDATE followups SET status='replied', replied_at=?, updated_at=? WHERE id=? AND org_id=?`,
      ).bind(now, now, resolvedFollowupId, route.org_id),
    );
  }
  const who = fuRow?.primary_contact_name ? String(fuRow.primary_contact_name).split(' ')[0] : message.from;
  const about = fuRow?.first_name ? ` about ${fuRow.first_name}` : '';
  stmts.push(
    env.DB.prepare(
      `INSERT INTO activity (org_id, kind, text, bold, link, at) VALUES (?, 'reply', ?, 'replied', ?, ?)`,
    ).bind(route.org_id, `${who} replied by email${about}`, resolvedFollowupId ? `/calls/${resolvedFollowupId}` : `/people/families/${route.family_id}`, now),
  );

  await env.DB.batch(stmts);
}
