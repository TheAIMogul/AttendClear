-- M4: Organization setup completion, custom programs and sites, import batches with 24h undo,
-- and FK-safe removal of the 3-value program CHECK constraint on kids and sessions.

ALTER TABLE organizations ADD COLUMN setup_completed_at TEXT;
UPDATE organizations SET setup_completed_at = datetime('now') WHERE id = 1;

CREATE TABLE IF NOT EXISTS programs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  is_private INTEGER NOT NULL DEFAULT 0,
  archived_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (org_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_programs_org ON programs(org_id);

INSERT OR IGNORE INTO programs (org_id, slug, name, is_private) VALUES
  (1, 'mentoring', 'Mentoring', 0),
  (1, 'workshop', 'Workshops', 0),
  (1, 'counseling', 'Counseling', 1);

CREATE TABLE IF NOT EXISTS sites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  short_name TEXT,
  archived_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (org_id, name)
);
CREATE INDEX IF NOT EXISTS idx_sites_org ON sites(org_id);

INSERT OR IGNORE INTO sites (org_id, name, short_name) VALUES
  (1, 'Citrus Grove MS', 'Citrus Grove'),
  (1, 'West Little River CC', 'West Little River'),
  (1, 'Tidepath office', 'Office');

CREATE TABLE IF NOT EXISTS import_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by_user_id INTEGER REFERENCES users(id),
  filename TEXT NOT NULL,
  rows_total INTEGER NOT NULL DEFAULT 0,
  kids_created INTEGER NOT NULL DEFAULT 0,
  families_created INTEGER NOT NULL DEFAULT 0,
  linked_count INTEGER NOT NULL DEFAULT 0,
  missing_email_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  undo_expires_at INTEGER NOT NULL,
  undone_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_import_batches_org ON import_batches(org_id, id DESC);

CREATE TABLE IF NOT EXISTS import_batch_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  batch_id INTEGER NOT NULL REFERENCES import_batches(id) ON DELETE CASCADE,
  entity TEXT NOT NULL CHECK (entity IN ('family','kid','signup','alias')),
  entity_id INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_import_batch_items_batch ON import_batch_items(org_id, batch_id);

-- FK-safe rebuild of kids and sessions (removing the 3-value program CHECK constraint and adding program_id/site_id)
-- together with all descendant tables referencing kids/sessions so DROP TABLE succeeds under D1 foreign_keys=ON.

CREATE TABLE kids_new (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL DEFAULT 1,
  family_id INTEGER REFERENCES families(id),
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  preferred_name TEXT,
  dob TEXT,
  school TEXT,
  grade TEXT,
  program TEXT NOT NULL,
  program_id INTEGER REFERENCES programs(id),
  site TEXT,
  site_id INTEGER REFERENCES sites(id),
  enrolled_at TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','changed_school','exited')),
  scenario_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO kids_new (
  id, org_id, family_id, first_name, last_name, preferred_name, dob, school, grade,
  program, program_id, site, site_id, enrolled_at, status, scenario_id, created_at
)
SELECT
  k.id, k.org_id, k.family_id, k.first_name, k.last_name, k.preferred_name, k.dob, k.school, k.grade,
  k.program,
  (SELECT p.id FROM programs p WHERE p.org_id = k.org_id AND (p.slug = lower(k.program) OR lower(p.name) = lower(k.program)) LIMIT 1),
  k.site,
  (SELECT s.id FROM sites s WHERE s.org_id = k.org_id AND s.name = k.site LIMIT 1),
  k.enrolled_at, k.status, k.scenario_id, k.created_at
FROM kids k;

CREATE TABLE sessions_new (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL DEFAULT 1,
  program TEXT NOT NULL,
  program_id INTEGER REFERENCES programs(id),
  site TEXT NOT NULL,
  site_id INTEGER REFERENCES sites(id),
  held_at TEXT NOT NULL,
  start_time TEXT,
  facilitator_mentor_id INTEGER REFERENCES mentors(id),
  source TEXT NOT NULL CHECK (source IN ('photo','manual','seed')),
  photo_key TEXT,
  photo_url TEXT,
  photo_sha256 TEXT,
  header_confidence REAL,
  read_json TEXT,
  read_source TEXT,
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('uploaded','read','confirmed')),
  captured_by TEXT,
  captured_at TEXT,
  scenario_id INTEGER,
  title TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (org_id, photo_sha256)
);
INSERT INTO sessions_new (
  id, org_id, program, program_id, site, site_id, held_at, start_time, facilitator_mentor_id, source,
  photo_key, photo_url, photo_sha256, header_confidence, read_json, read_source,
  status, captured_by, captured_at, scenario_id, title, created_at
)
SELECT
  s.id, s.org_id, s.program,
  (SELECT p.id FROM programs p WHERE p.org_id = s.org_id AND (p.slug = lower(s.program) OR lower(p.name) = lower(s.program)) LIMIT 1),
  s.site,
  (SELECT st.id FROM sites st WHERE st.org_id = s.org_id AND st.name = s.site LIMIT 1),
  s.held_at, s.start_time, s.facilitator_mentor_id, s.source,
  s.photo_key, s.photo_url, s.photo_sha256, s.header_confidence, s.read_json, s.read_source,
  s.status, s.captured_by, s.captured_at, s.scenario_id, s.title, s.created_at
FROM sessions s;

CREATE TABLE kid_status_history_new (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL DEFAULT 1,
  kid_id INTEGER NOT NULL REFERENCES kids_new(id),
  from_status TEXT,
  to_status TEXT,
  from_school TEXT,
  to_school TEXT,
  changed_at TEXT NOT NULL,
  note TEXT
);
INSERT INTO kid_status_history_new (id, org_id, kid_id, from_status, to_status, from_school, to_school, changed_at, note)
SELECT id, org_id, kid_id, from_status, to_status, from_school, to_school, changed_at, note FROM kid_status_history;

CREATE TABLE matches_new (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL DEFAULT 1,
  kid_id INTEGER NOT NULL REFERENCES kids_new(id),
  mentor_id INTEGER NOT NULL REFERENCES mentors(id),
  started_at TEXT NOT NULL,
  ended_at TEXT
);
INSERT INTO matches_new (id, org_id, kid_id, mentor_id, started_at, ended_at)
SELECT id, org_id, kid_id, mentor_id, started_at, ended_at FROM matches;

CREATE TABLE attendance_new (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL DEFAULT 1,
  session_id INTEGER NOT NULL REFERENCES sessions_new(id),
  kid_id INTEGER REFERENCES kids_new(id),
  raw_text TEXT,
  mark TEXT NOT NULL CHECK (mark IN ('present','absent','unclear')),
  row_index INTEGER,
  bbox TEXT,
  match_probability REAL,
  match_method TEXT CHECK (match_method IN ('auto','staff','new','skipped')),
  confirmed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO attendance_new (id, org_id, session_id, kid_id, raw_text, mark, row_index, bbox, match_probability, match_method, confirmed_at, created_at)
SELECT id, org_id, session_id, kid_id, raw_text, mark, row_index, bbox, match_probability, match_method, confirmed_at, created_at FROM attendance;

CREATE TABLE signups_new (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'webform',
  raw_json TEXT NOT NULL,
  received_at TEXT NOT NULL,
  family_id INTEGER REFERENCES families(id),
  kid_id INTEGER REFERENCES kids_new(id),
  resolve_probability REAL,
  resolved_by TEXT,
  status TEXT NOT NULL DEFAULT 'linked' CHECK (status IN ('linked','new','review'))
);
INSERT INTO signups_new (id, org_id, source, raw_json, received_at, family_id, kid_id, resolve_probability, resolved_by, status)
SELECT id, org_id, source, raw_json, received_at, family_id, kid_id, resolve_probability, resolved_by, status FROM signups;

CREATE TABLE hours_new (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL DEFAULT 1,
  mentor_id INTEGER NOT NULL REFERENCES mentors(id),
  session_id INTEGER REFERENCES sessions_new(id),
  held_on TEXT NOT NULL,
  site TEXT,
  program TEXT,
  hours REAL NOT NULL,
  reported_at TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('sheet','text','form','seed')),
  raw_text TEXT,
  dedupe_key TEXT NOT NULL,
  superseded_by INTEGER,
  note TEXT
);
INSERT INTO hours_new (id, org_id, mentor_id, session_id, held_on, site, program, hours, reported_at, source, raw_text, dedupe_key, superseded_by, note)
SELECT id, org_id, mentor_id, session_id, held_on, site, program, hours, reported_at, source, raw_text, dedupe_key, superseded_by, note FROM hours;

CREATE TABLE followups_new (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL DEFAULT 1,
  kid_id INTEGER NOT NULL REFERENCES kids_new(id),
  family_id INTEGER REFERENCES families(id),
  reason_json TEXT,
  severity TEXT NOT NULL CHECK (severity IN ('fine','watch','call','urgent')),
  severity_score REAL,
  severity_confidence REAL,
  needs_review INTEGER DEFAULT 0,
  language TEXT,
  draft_text TEXT,
  draft_translation TEXT,
  facts_json TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','sent','replied','closed','not_needed')),
  first_miss_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT,
  sent_at TEXT,
  replied_at TEXT,
  closed_at TEXT
);
INSERT INTO followups_new (id, org_id, kid_id, family_id, reason_json, severity, severity_score, severity_confidence, needs_review, language, draft_text, draft_translation, facts_json, status, first_miss_at, created_at, updated_at, sent_at, replied_at, closed_at)
SELECT id, org_id, kid_id, family_id, reason_json, severity, severity_score, severity_confidence, needs_review, language, draft_text, draft_translation, facts_json, status, first_miss_at, created_at, updated_at, sent_at, replied_at, closed_at FROM followups;

CREATE TABLE contacts_new (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL DEFAULT 1,
  family_id INTEGER REFERENCES families(id),
  kid_id INTEGER REFERENCES kids_new(id),
  followup_id INTEGER REFERENCES followups_new(id),
  kind TEXT NOT NULL CHECK (kind IN ('call','text','note','reply')),
  body TEXT,
  happened_at TEXT NOT NULL
);
INSERT INTO contacts_new (id, org_id, family_id, kid_id, followup_id, kind, body, happened_at)
SELECT id, org_id, family_id, kid_id, followup_id, kind, body, happened_at FROM contacts;

CREATE TABLE messages_new (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL DEFAULT 1,
  followup_id INTEGER REFERENCES followups_new(id),
  family_id INTEGER REFERENCES families(id),
  channel TEXT NOT NULL CHECK (channel IN ('whatsapp','sms')),
  direction TEXT NOT NULL CHECK (direction IN ('out','in')),
  to_number TEXT,
  body TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'sandbox',
  provider_message_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  created_at TEXT NOT NULL,
  updated_at TEXT
);
INSERT INTO messages_new (id, org_id, followup_id, family_id, channel, direction, to_number, body, provider, provider_message_id, status, created_at, updated_at)
SELECT id, org_id, followup_id, family_id, channel, direction, to_number, body, provider, provider_message_id, status, created_at, updated_at FROM messages;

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

-- Drop leaf-to-root so zero tables reference any dropped table
DROP TABLE message_events;
DROP TABLE messages;
DROP TABLE contacts;
DROP TABLE followups;
DROP TABLE hours;
DROP TABLE signups;
DROP TABLE attendance;
DROP TABLE matches;
DROP TABLE kid_status_history;
DROP TABLE sessions;
DROP TABLE kids;

-- Rename root-to-leaf (SQLite rewrites FK references automatically)
ALTER TABLE kids_new RENAME TO kids;
ALTER TABLE sessions_new RENAME TO sessions;
ALTER TABLE kid_status_history_new RENAME TO kid_status_history;
ALTER TABLE matches_new RENAME TO matches;
ALTER TABLE attendance_new RENAME TO attendance;
ALTER TABLE signups_new RENAME TO signups;
ALTER TABLE hours_new RENAME TO hours;
ALTER TABLE followups_new RENAME TO followups;
ALTER TABLE contacts_new RENAME TO contacts;
ALTER TABLE messages_new RENAME TO messages;
ALTER TABLE message_events_new RENAME TO message_events;

-- Recreate all indexes
CREATE INDEX IF NOT EXISTS idx_kids_family ON kids(family_id);
CREATE INDEX IF NOT EXISTS idx_kids_org ON kids(org_id);
CREATE INDEX IF NOT EXISTS idx_sessions_held ON sessions(held_at);
CREATE INDEX IF NOT EXISTS idx_sessions_org_held ON sessions(org_id, held_at);
CREATE INDEX IF NOT EXISTS idx_ksh_org ON kid_status_history(org_id);
CREATE INDEX IF NOT EXISTS idx_matches_org ON matches(org_id);
CREATE INDEX IF NOT EXISTS idx_att_session ON attendance(session_id);
CREATE INDEX IF NOT EXISTS idx_att_kid ON attendance(kid_id);
CREATE INDEX IF NOT EXISTS idx_att_org ON attendance(org_id);
CREATE INDEX IF NOT EXISTS idx_signups_org ON signups(org_id);
CREATE INDEX IF NOT EXISTS idx_hours_key ON hours(dedupe_key);
CREATE INDEX IF NOT EXISTS idx_hours_org ON hours(org_id);
CREATE INDEX IF NOT EXISTS idx_fu_status ON followups(status, severity);
CREATE INDEX IF NOT EXISTS idx_fu_org_status ON followups(org_id, status, severity);
CREATE INDEX IF NOT EXISTS idx_contacts_org ON contacts(org_id);
CREATE INDEX IF NOT EXISTS idx_msg_followup ON messages(followup_id);
CREATE INDEX IF NOT EXISTS idx_messages_org ON messages(org_id);
CREATE INDEX IF NOT EXISTS idx_message_events_org ON message_events(org_id);
