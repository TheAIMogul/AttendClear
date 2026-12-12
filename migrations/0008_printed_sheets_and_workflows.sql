-- M5: Printable attendance sheets with QR codes, durable Cloudflare Workflow read tracking on sessions.

CREATE TABLE IF NOT EXISTS printed_sheets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  code TEXT NOT NULL UNIQUE,
  program_id INTEGER REFERENCES programs(id),
  program TEXT NOT NULL,
  site_id INTEGER REFERENCES sites(id),
  site TEXT NOT NULL,
  held_at TEXT NOT NULL,
  facilitator_name TEXT,
  roster_json TEXT NOT NULL,
  blank_rows INTEGER NOT NULL DEFAULT 6,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_printed_sheets_org ON printed_sheets(org_id, held_at DESC, id DESC);

ALTER TABLE sessions ADD COLUMN printed_sheet_id INTEGER REFERENCES printed_sheets(id);
ALTER TABLE sessions ADD COLUMN qr_payload TEXT;
ALTER TABLE sessions ADD COLUMN workflow_id TEXT;
ALTER TABLE sessions ADD COLUMN workflow_status TEXT;
ALTER TABLE sessions ADD COLUMN workflow_error TEXT;
