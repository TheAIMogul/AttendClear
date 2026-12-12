import { HttpError, type Env } from './util';

export type TesterForm = {
  name: string; email: string; organization: string; role?: string; org_type?: string;
  people_served?: string; phone?: string; notes?: string; website?: string; // website = honeypot
};

const clip = (v: unknown, n: number) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c));

async function sendOwnerAlert(
  env: Env,
  f: { name: string; email: string; organization: string; role: string; org_type: string; people_served: string; phone: string; notes: string },
  position: number,
  returning: boolean,
): Promise<void> {
  const alertTo = env.EARLY_ACCESS_ALERT_EMAIL?.trim();
  if (!env.EMAIL || !alertTo) return;
  const statusLabel = returning ? 'updated submission' : 'new sign-up';
  const subject = `AttendClear early access #${position}: ${f.organization} (${statusLabel})`;
  const rows: [string, string][] = [
    ['Waitlist position', `#${position} (${statusLabel})`],
    ['Name', f.name],
    ['Email', f.email],
    ['Organization', f.organization],
    ...(f.role ? [['Role', f.role] as [string, string]] : []),
    ...(f.org_type ? [['Program type', f.org_type] as [string, string]] : []),
    ...(f.people_served ? [['Youth served', f.people_served] as [string, string]] : []),
    ...(f.phone ? [['Phone', f.phone] as [string, string]] : []),
    ...(f.notes ? [['Notes', f.notes] as [string, string]] : []),
  ];
  const text = rows.map(([k, v]) => `${k}: ${v}`).join('\n');
  const htmlRows = rows
    .map(([k, v]) => `<tr><td style="padding:6px 12px 6px 0;font-weight:600;color:#4b5563;vertical-align:top;white-space:nowrap;">${esc(k)}</td><td style="padding:6px 0;color:#111111;">${esc(v).replace(/\n/g, '<br>')}</td></tr>`)
    .join('');
  const html = `<!doctype html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f6f7fb;padding:24px;margin:0;">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:16px;padding:24px;">
      <h2 style="margin:0 0 14px;font-size:18px;color:#111111;">Early access ${esc(statusLabel)} (#${position})</h2>
      <table style="border-collapse:collapse;width:100%;font-size:14px;line-height:1.5;">${htmlRows}</table>
    </div>
  </body></html>`;
  try {
    await env.EMAIL.send({
      from: { email: env.EMAIL_FROM || 'hello@attendclear.com', name: 'AttendClear' },
      to: alertTo,
      subject,
      text,
      html,
    });
  } catch (err) {
    console.error('early access owner alert email failed', err);
  }
}

export async function join(env: Env, body: TesterForm) {
  const f = {
    name: clip(body.name, 120), email: clip(body.email, 200).toLowerCase(), organization: clip(body.organization, 160),
    role: clip(body.role, 120), org_type: clip(body.org_type, 40), people_served: clip(body.people_served, 40),
    phone: clip(body.phone, 40), notes: clip(body.notes, 2000),
  };
  if (clip(body.website, 200)) return { ok: true, position: 0, returning: false }; // bot filled the hidden field
  if (!f.name || !f.organization) throw new HttpError(400, 'missing', 'Please add your name and organization.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email)) throw new HttpError(400, 'email', 'That email address doesn\'t look right.');
  const existing = await env.DB.prepare('SELECT id FROM early_testers WHERE email=?').bind(f.email).first<{ id: number }>();
  await env.DB.prepare(
    `INSERT INTO early_testers (name,email,organization,role,org_type,people_served,phone,notes) VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT(email) DO UPDATE SET name=excluded.name, organization=excluded.organization, role=excluded.role, org_type=excluded.org_type,
       people_served=excluded.people_served, phone=excluded.phone, notes=excluded.notes, updated_at=datetime('now')`,
  ).bind(f.name, f.email, f.organization, f.role || null, f.org_type || null, f.people_served || null, f.phone || null, f.notes || null).run();
  const row = await env.DB.prepare('SELECT (SELECT COUNT(*) FROM early_testers WHERE id <= t.id) pos FROM early_testers t WHERE email=?').bind(f.email).first<{ pos: number }>();
  const position = row?.pos ?? 0;
  const returning = !!existing;
  await sendOwnerAlert(env, f, position, returning);
  return { ok: true, position, returning };
}

export async function count(env: Env) {
  const r = await env.DB.prepare('SELECT COUNT(*) n FROM early_testers').first<{ n: number }>();
  return { count: r?.n ?? 0 };
}
