-- M6: Real family email messaging via Cloudflare Queues + Email Service,
-- inbound reply routing tokens, email consent tracking, and one-click unsubscribe.

ALTER TABLE families ADD COLUMN email_consent_at TEXT;
ALTER TABLE families ADD COLUMN email_consent_method TEXT;
ALTER TABLE families ADD COLUMN email_consent_by TEXT;
ALTER TABLE families ADD COLUMN email_unsubscribed_at TEXT;
ALTER TABLE families ADD COLUMN unsubscribe_token TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_families_unsub_token ON families(unsubscribe_token);

-- FK-safe rebuild of messages and message_events under D1 foreign_keys=ON to widen channel CHECK to include 'email'
-- and add email delivery metadata columns.
CREATE TABLE messages_new (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL DEFAULT 1,
  followup_id INTEGER REFERENCES followups(id),
  family_id INTEGER REFERENCES families(id),
  channel TEXT NOT NULL CHECK (channel IN ('whatsapp','sms','email')),
  direction TEXT NOT NULL CHECK (direction IN ('out','in')),
  to_number TEXT,
  to_email TEXT,
  subject TEXT,
  reply_token TEXT,
  body TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'sandbox',
  provider_message_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT
);
INSERT INTO messages_new (
  id, org_id, followup_id, family_id, channel, direction, to_number, body,
  provider, provider_message_id, status, created_at, updated_at
)
SELECT
  id, org_id, followup_id, family_id, channel, direction, to_number, body,
  provider, provider_message_id, status, created_at, updated_at
FROM messages;

CREATE TABLE message_events_new (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL DEFAULT 1,
  message_id INTEGER NOT NULL REFERENCES messages_new(id),
  status TEXT NOT NULL,
  payload TEXT,
  at TEXT NOT NULL
);
INSERT INTO message_events_new (id, org_id, message_id, status, payload, at)
SELECT id, org_id, message_id, status, payload, at FROM message_events;

DROP TABLE message_events;
DROP TABLE messages;

ALTER TABLE messages_new RENAME TO messages;
ALTER TABLE message_events_new RENAME TO message_events;

CREATE INDEX IF NOT EXISTS idx_msg_followup ON messages(followup_id);
CREATE INDEX IF NOT EXISTS idx_messages_org ON messages(org_id);
CREATE INDEX IF NOT EXISTS idx_messages_provider_id ON messages(provider_message_id);
CREATE INDEX IF NOT EXISTS idx_message_events_org ON message_events(org_id);

CREATE TABLE IF NOT EXISTS email_reply_routes (
  token TEXT PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  followup_id INTEGER REFERENCES followups(id),
  message_id INTEGER REFERENCES messages(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_email_reply_routes_org ON email_reply_routes(org_id, followup_id);
