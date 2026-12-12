// Channel provider for follow-up messages. Provider = sandbox that mirrors the WhatsApp Business Cloud API lifecycle:
// a wamid message id, then sent → delivered → read status webhooks, and (sandbox only) a simulated parent reply.
// Nothing leaves this system: no real phone receives these messages.
import type { Lang } from '../../shared/types';
import { respond } from './ai';
import { enqueueFollowupEmail } from './email-messaging';
import { getOrg } from './org';
import { type Env, HttpError, addDays, isDemo, nowISO, todayISO, LANG_NAME } from './util';

type Row = Record<string, any>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function event(env: Env, orgId: number, timeZone: string, messageId: number, status: string, payload: object = {}) {
  const at = nowISO(env, timeZone);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO message_events (org_id, message_id, status, payload, at) VALUES (?,?,?,?,?)`).bind(orgId, messageId, status, JSON.stringify(payload), at),
    env.DB.prepare(`UPDATE messages SET status=?, updated_at=? WHERE id=? AND org_id=?`).bind(status, at, messageId, orgId),
  ]);
}

export async function send(
  env: Env,
  orgId: number,
  ctx: { waitUntil(p: Promise<unknown>): void },
  followupId: number,
  channel: 'whatsapp' | 'sms' | 'email',
  origin = 'https://attendclear.com',
) {
  if (!isDemo(env)) {
    const owned = await env.DB.prepare(`SELECT id FROM followups WHERE id=? AND org_id=?`).bind(followupId, orgId).first();
    if (!owned) throw new HttpError(404, 'no_followup', 'That follow-up does not exist.');
    if (channel !== 'email') {
      throw new HttpError(400, 'channel_coming_soon', 'Text messages are coming soon. Send an email or call the family.');
    }
    return enqueueFollowupEmail(env, orgId, followupId, origin);
  }
  const org = await getOrg(env, orgId);
  const fu = await env.DB.prepare(
    `SELECT fu.*, f.phone, f.primary_contact_name, f.language AS flang, k.first_name
     FROM followups fu
     JOIN families f ON f.id=fu.family_id AND f.org_id=fu.org_id
     JOIN kids k ON k.id=fu.kid_id AND k.org_id=fu.org_id
     WHERE fu.id=? AND fu.org_id=?`,
  ).bind(followupId, orgId).first<Row>();
  if (!fu) throw new HttpError(404, 'no_followup', 'That follow-up does not exist.');
  if (!fu.draft_text) throw new HttpError(400, 'no_draft', 'There is no message to send yet.');
  if (fu.status === 'sent' || fu.status === 'replied') throw new HttpError(409, 'already_sent', 'This message was already sent.');
  const now = nowISO(env, org.time_zone);
  const wamid = `wamid.HBgL${crypto.randomUUID().replace(/-/g, '').slice(0, 20).toUpperCase()}`;
  const r = await env.DB.prepare(
    `INSERT INTO messages (org_id, followup_id, family_id, channel, direction, to_number, body, provider, provider_message_id, status, created_at, updated_at)
     VALUES (?,?,?,?, 'out', ?,?,?,?, 'queued', ?, ?)`,
  ).bind(orgId, followupId, fu.family_id, channel === 'email' ? 'whatsapp' : channel, fu.phone, fu.draft_text, channel === 'sms' ? 'sms_sandbox' : 'whatsapp_sandbox', channel === 'sms' ? `SM${wamid.slice(10, 42)}` : wamid, now, now).run();
  const mid = Number(r.meta.last_row_id);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO message_events (org_id, message_id, status, payload, at) VALUES (?,?, 'queued', '{}', ?)`).bind(orgId, mid, now),
    env.DB.prepare(`UPDATE followups SET status='sent', sent_at=?, updated_at=? WHERE id=? AND org_id=?`).bind(now, now, followupId, orgId),
    env.DB.prepare(`INSERT INTO activity (org_id, kind, text, bold, link, at) VALUES (?, 'send', ?, ?, ?, ?)`).bind(orgId, `Sent ${fu.first_name}'s family a ${LANG_NAME[fu.language] ?? ''} message on ${channel === 'whatsapp' ? 'WhatsApp' : 'SMS'}`, `${fu.first_name}'s family`, `/calls/${followupId}`, now),
    env.DB.prepare(`UPDATE integrations SET last_sync_at=? WHERE org_id=? AND key=?`).bind(now, orgId, channel),
  ]);
  // Status webhooks and simulated parent reply (demo sandbox only)
  if (isDemo(env)) {
    ctx.waitUntil((async () => {
      await sleep(1200); await event(env, orgId, org.time_zone, mid, 'sent', { conversation: { origin: { type: 'utility' } } });
      await sleep(1800); await event(env, orgId, org.time_zone, mid, 'delivered');
      await sleep(4500); await event(env, orgId, org.time_zone, mid, 'read');
      await sleep(3500);
      try { await simulateReply(env, orgId, org.time_zone, followupId, mid, fu); } catch (e) { console.error('sandbox reply failed', e); }
    })());
  }
  return mid;
}

async function simulateReply(env: Env, orgId: number, timeZone: string, followupId: number, outId: number, fu: Row) {
  const still = await env.DB.prepare(`SELECT status FROM followups WHERE id=? AND org_id=?`).bind(followupId, orgId).first<Row>();
  if (!still || still.status !== 'sent') return;
  const lang = (fu.flang || fu.language || 'en') as Lang;
  const raw = await respond(env, orgId, 'sandbox_reply', {
    instructions: `You play ${fu.primary_contact_name}, the parent of ${fu.first_name}, replying on WhatsApp to a message from their kid's youth program. Write a short, natural reply (1 to 2 sentences) in ${LANG_NAME[lang]}${lang === 'ht' ? ' (Kreyòl ayisyen)' : ''}, the way a busy parent texts. Give one ordinary, believable reason for the missed sessions (for example illness, transportation, a schedule change) and say the kid will come to the next session. Do not mention being an AI. Return JSON.`,
    input: `Message received: ${fu.draft_text}`,
    schema: { name: 'reply', schema: { type: 'object', additionalProperties: false, required: ['reply', 'english'], properties: { reply: { type: 'string' }, english: { type: 'string' } } } },
    effort: 'none', timeoutMs: 20000,
  });
  const j = JSON.parse(raw) as { reply: string; english: string };
  const now = nowISO(env, timeZone);
  const r = await env.DB.prepare(
    `INSERT INTO messages (org_id, followup_id, family_id, channel, direction, to_number, body, provider, provider_message_id, status, created_at, updated_at)
     VALUES (?,?,?, 'whatsapp', 'in', NULL, ?, 'whatsapp_sandbox', ?, 'received', ?, ?)`,
  ).bind(orgId, followupId, fu.family_id, j.reply, `wamid.IN${crypto.randomUUID().replace(/-/g, '').slice(0, 18).toUpperCase()}`, now, now).run();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO message_events (org_id, message_id, status, payload, at) VALUES (?,?, 'received', ?, ?)`).bind(orgId, r.meta.last_row_id, JSON.stringify({ english: j.english, simulated: true }), now),
    env.DB.prepare(`UPDATE followups SET status='replied', replied_at=?, updated_at=? WHERE id=? AND org_id=?`).bind(now, now, followupId, orgId),
    env.DB.prepare(`INSERT INTO contacts (org_id, family_id, kid_id, followup_id, kind, body, happened_at) VALUES (?,?,?,?, 'reply', ?, ?)`).bind(orgId, fu.family_id, fu.kid_id, followupId, lang === 'en' ? j.reply : `${j.reply} (${j.english})`, now),
    env.DB.prepare(`INSERT INTO activity (org_id, kind, text, bold, link, at) VALUES (?, 'reply', ?, 'replied', ?, ?)`).bind(orgId, `${fu.primary_contact_name.split(' ')[0]} replied on WhatsApp about ${fu.first_name}`, `/calls/${followupId}`, now),
  ]);
  void outId;
}

export async function markCalled(env: Env, orgId: number, followupId: number, note?: string) {
  const org = await getOrg(env, orgId);
  const fu = await env.DB.prepare(`SELECT * FROM followups WHERE id=? AND org_id=?`).bind(followupId, orgId).first<Row>();
  if (!fu) throw new HttpError(404, 'no_followup', 'That follow-up does not exist.');
  const now = nowISO(env, org.time_zone);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO contacts (org_id, family_id, kid_id, followup_id, kind, body, happened_at) VALUES (?,?,?,?, 'call', ?, ?)`).bind(orgId, fu.family_id, fu.kid_id, followupId, note || 'Called the family.', now),
    env.DB.prepare(`UPDATE followups SET status='closed', closed_at=?, updated_at=? WHERE id=? AND org_id=?`).bind(now, now, followupId, orgId),
  ]);
}

export async function markReplied(env: Env, orgId: number, followupId: number, body?: string) {
  const org = await getOrg(env, orgId);
  const fu = await env.DB.prepare(`SELECT * FROM followups WHERE id=? AND org_id=?`).bind(followupId, orgId).first<Row>();
  if (!fu) throw new HttpError(404, 'no_followup', 'That follow-up does not exist.');
  const now = nowISO(env, org.time_zone);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO contacts (org_id, family_id, kid_id, followup_id, kind, body, happened_at) VALUES (?,?,?,?, 'reply', ?, ?)`).bind(orgId, fu.family_id, fu.kid_id, followupId, body || 'Family replied (logged by staff).', now),
    env.DB.prepare(`UPDATE followups SET status='replied', replied_at=?, updated_at=? WHERE id=? AND org_id=?`).bind(now, now, followupId, orgId),
  ]);
}

export async function markNotNeeded(env: Env, orgId: number, followupId: number) {
  const org = await getOrg(env, orgId);
  const fu = await env.DB.prepare(`SELECT id FROM followups WHERE id=? AND org_id=?`).bind(followupId, orgId).first<Row>();
  if (!fu) throw new HttpError(404, 'no_followup', 'That follow-up does not exist.');
  const now = nowISO(env, org.time_zone);
  await env.DB.prepare(`UPDATE followups SET status='not_needed', closed_at=?, updated_at=? WHERE id=? AND org_id=?`).bind(now, now, followupId, orgId).run();
}

/** Nightly nudge: sent more than 3 days ago with no reply → back to the call list. */
export async function nudgeStale(env: Env, orgId: number) {
  const org = await getOrg(env, orgId);
  const cutoff = addDays(todayISO(env, org.time_zone), -3);
  const stale = (await env.DB.prepare(`SELECT id FROM followups WHERE org_id=? AND status='sent' AND sent_at < ?`).bind(orgId, cutoff).all()).results as Row[];
  const now = nowISO(env, org.time_zone);
  for (const s of stale) await env.DB.prepare(`UPDATE followups SET status='open', updated_at=? WHERE id=? AND org_id=?`).bind(now, s.id, orgId).run();
  return stale.length;
}
