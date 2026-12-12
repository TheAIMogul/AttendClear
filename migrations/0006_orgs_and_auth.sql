-- Multi-tenant organizations, passwordless email sign-in, staff invites, and org_id isolation across all tenant tables.

CREATE TABLE IF NOT EXISTS organizations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  time_zone TEXT NOT NULL DEFAULT 'America/New_York',
  fiscal_year_start_month INTEGER NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  office_phone TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO organizations (id, slug, name, time_zone, fiscal_year_start_month, office_phone)
VALUES (1, 'demo-tidepath', 'Tidepath Family Alliance', 'America/New_York', 7, '(305) 555-0142');

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS memberships (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner','staff','mentor')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_memberships_org ON memberships(org_id);

CREATE TABLE IF NOT EXISTS sessions_auth (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_auth_user ON sessions_auth(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_auth_exp ON sessions_auth(expires_at);

CREATE TABLE IF NOT EXISTS login_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  org_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
  pending_org_name TEXT,
  pending_user_name TEXT,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_tokens_email ON login_tokens(email);
CREATE INDEX IF NOT EXISTS idx_login_tokens_exp ON login_tokens(expires_at);

CREATE TABLE IF NOT EXISTS invites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'staff' CHECK (role IN ('owner','staff')),
  invited_by_user_id INTEGER REFERENCES users(id),
  expires_at INTEGER NOT NULL,
  accepted_at INTEGER,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invites_org_email ON invites(org_id, email);

-- Add org_id to tenant tables that do not require UNIQUE/PK or FK-parent rebuilds
ALTER TABLE families ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_families_org ON families(org_id);

ALTER TABLE kids ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_kids_org ON kids(org_id);

ALTER TABLE kid_status_history ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_ksh_org ON kid_status_history(org_id);

ALTER TABLE mentors ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_mentors_org ON mentors(org_id);

ALTER TABLE matches ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_matches_org ON matches(org_id);

ALTER TABLE signups ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_signups_org ON signups(org_id);

ALTER TABLE followups ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_fu_org_status ON followups(org_id, status, severity);

ALTER TABLE contacts ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_contacts_org ON contacts(org_id);

ALTER TABLE messages ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_messages_org ON messages(org_id);

ALTER TABLE message_events ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_message_events_org ON message_events(org_id);

ALTER TABLE activity ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_activity_org ON activity(org_id);

ALTER TABLE report_snapshots ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_report_snapshots_org ON report_snapshots(org_id);

ALTER TABLE ai_calls ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_ai_calls_org ON ai_calls(org_id);

ALTER TABLE scenarios ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_scenarios_org ON scenarios(org_id);

-- Table-rebuild 1: sessions + its FK children (attendance, hours) so DROP TABLE sessions succeeds under D1 foreign_keys=ON.
CREATE TABLE sessions_new (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL DEFAULT 1,
  program TEXT NOT NULL CHECK (program IN ('mentoring','counseling','workshop')),
  site TEXT NOT NULL,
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
  id, org_id, program, site, held_at, start_time, facilitator_mentor_id, source,
  photo_key, photo_url, photo_sha256, header_confidence, read_json, read_source,
  status, captured_by, captured_at, scenario_id, title, created_at
)
SELECT
  id, 1, program, site, held_at, start_time, facilitator_mentor_id, source,
  photo_key, photo_url, photo_sha256, header_confidence, read_json, read_source,
  status, captured_by, captured_at, scenario_id, title, created_at
FROM sessions;

CREATE TABLE attendance_new (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL DEFAULT 1,
  session_id INTEGER NOT NULL REFERENCES sessions_new(id),
  kid_id INTEGER REFERENCES kids(id),
  raw_text TEXT,
  mark TEXT NOT NULL CHECK (mark IN ('present','absent','unclear')),
  row_index INTEGER,
  bbox TEXT,
  match_probability REAL,
  match_method TEXT CHECK (match_method IN ('auto','staff','new','skipped')),
  confirmed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO attendance_new (
  id, org_id, session_id, kid_id, raw_text, mark, row_index, bbox,
  match_probability, match_method, confirmed_at, created_at
)
SELECT
  id, 1, session_id, kid_id, raw_text, mark, row_index, bbox,
  match_probability, match_method, confirmed_at, created_at
FROM attendance;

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
INSERT INTO hours_new (
  id, org_id, mentor_id, session_id, held_on, site, program, hours,
  reported_at, source, raw_text, dedupe_key, superseded_by, note
)
SELECT
  id, 1, mentor_id, session_id, held_on, site, program, hours,
  reported_at, source, raw_text, dedupe_key, superseded_by, note
FROM hours;

DROP TABLE attendance;
DROP TABLE hours;
DROP TABLE sessions;

ALTER TABLE sessions_new RENAME TO sessions;
ALTER TABLE attendance_new RENAME TO attendance;
ALTER TABLE hours_new RENAME TO hours;

CREATE INDEX IF NOT EXISTS idx_sessions_held ON sessions(held_at);
CREATE INDEX IF NOT EXISTS idx_sessions_org_held ON sessions(org_id, held_at);
CREATE INDEX IF NOT EXISTS idx_att_session ON attendance(session_id);
CREATE INDEX IF NOT EXISTS idx_att_kid ON attendance(kid_id);
CREATE INDEX IF NOT EXISTS idx_att_org ON attendance(org_id);
CREATE INDEX IF NOT EXISTS idx_hours_key ON hours(dedupe_key);
CREATE INDEX IF NOT EXISTS idx_hours_org ON hours(org_id);

-- Table-rebuild 2: aliases (scope UNIQUE by org_id)
CREATE TABLE aliases_new (
  id INTEGER PRIMARY KEY,
  org_id INTEGER NOT NULL DEFAULT 1,
  entity TEXT NOT NULL CHECK (entity IN ('kid','family','mentor')),
  entity_id INTEGER NOT NULL,
  raw_text TEXT NOT NULL,
  normalized TEXT NOT NULL,
  source TEXT,
  source_ref TEXT,
  probability REAL,
  first_seen_at TEXT NOT NULL,
  UNIQUE (org_id, entity, entity_id, normalized)
);
INSERT INTO aliases_new (
  id, org_id, entity, entity_id, raw_text, normalized, source, source_ref, probability, first_seen_at
)
SELECT
  id, 1, entity, entity_id, raw_text, normalized, source, source_ref, probability, first_seen_at
FROM aliases;
DROP TABLE aliases;
ALTER TABLE aliases_new RENAME TO aliases;
CREATE INDEX IF NOT EXISTS idx_alias_norm ON aliases(normalized);
CREATE INDEX IF NOT EXISTS idx_alias_org_norm ON aliases(org_id, normalized);

-- Table-rebuild 3: integrations (scope PRIMARY KEY by org_id)
CREATE TABLE integrations_new (
  org_id INTEGER NOT NULL DEFAULT 1,
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'connected',
  mode TEXT NOT NULL DEFAULT 'sandbox',
  detail TEXT,
  last_sync_at TEXT,
  last_result TEXT,
  PRIMARY KEY (org_id, key)
);
INSERT INTO integrations_new (
  org_id, key, name, kind, status, mode, detail, last_sync_at, last_result
)
SELECT
  1, key, name, kind, status, mode, detail, last_sync_at, last_result
FROM integrations;
DROP TABLE integrations;
ALTER TABLE integrations_new RENAME TO integrations;
