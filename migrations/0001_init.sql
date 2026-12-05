-- Reviews automation: initial schema (docs/ARCHITECTURE.md, section 3.3).
-- All timestamps are UTC ISO-8601 ("2026-12-05T10:00:00.000Z"), the same format as
-- JavaScript's Date.toISOString(), so that string comparisons order correctly.

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE guardians (
  id              INTEGER PRIMARY KEY,
  full_name       TEXT NOT NULL,
  first_name      TEXT,
  phone_e164      TEXT NOT NULL UNIQUE,
  consent_status  TEXT NOT NULL DEFAULT 'unknown'
                  CHECK (consent_status IN ('granted','unknown','revoked')),
  consent_at      TEXT,
  consent_source  TEXT,
  opted_out_at    TEXT,
  last_asked_at   TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE students (
  id           INTEGER PRIMARY KEY,
  full_name    TEXT NOT NULL,
  first_name   TEXT NOT NULL,
  level        TEXT,
  guardian_id  INTEGER NOT NULL REFERENCES guardians(id),
  active       INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_students_guardian ON students(guardian_id);

CREATE TABLE events (
  id          INTEGER PRIMARY KEY,
  type        TEXT NOT NULL,
  title       TEXT NOT NULL,
  exam_name   TEXT,                           -- template variable {exam}
  teacher     TEXT,                           -- template variable {teacher}
  event_date  TEXT NOT NULL,
  notes       TEXT,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE event_participants (
  event_id    INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  student_id  INTEGER NOT NULL REFERENCES students(id),
  outcome     TEXT,                           -- informational only, NEVER used to filter (P1)
  PRIMARY KEY (event_id, student_id)
);

CREATE TABLE templates (
  id          INTEGER PRIMARY KEY,
  event_type  TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('initial','reminder')),
  name        TEXT NOT NULL,
  body        TEXT NOT NULL,
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE campaigns (
  id                    INTEGER PRIMARY KEY,
  event_id              INTEGER NOT NULL REFERENCES events(id),
  template_id           INTEGER NOT NULL REFERENCES templates(id),
  reminder_template_id  INTEGER REFERENCES templates(id),
  reminder_after_hours  INTEGER NOT NULL DEFAULT 72,
  status                TEXT NOT NULL DEFAULT 'draft'
                        CHECK (status IN ('draft','approved','sending','paused','done','cancelled')),
  send_mode             TEXT NOT NULL,
  scheduled_at          TEXT,
  approved_by           TEXT,
  approved_at           TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE messages (
  id                   INTEGER PRIMARY KEY,
  campaign_id          INTEGER NOT NULL REFERENCES campaigns(id),
  guardian_id          INTEGER NOT NULL REFERENCES guardians(id),
  kind                 TEXT NOT NULL CHECK (kind IN ('initial','reminder')),
  body                 TEXT NOT NULL,
  encoding             TEXT NOT NULL,
  segments             INTEGER NOT NULL,
  token                TEXT NOT NULL UNIQUE,
  status               TEXT NOT NULL
                       CHECK (status IN ('skipped','pending','queued','sending','sent',
                                         'delivered','failed','unknown','cancelled')),
  skip_reason          TEXT,
  attempts             INTEGER NOT NULL DEFAULT 0,
  next_attempt_at      TEXT,
  claimed_at           TEXT,
  claim_id             TEXT,
  provider_message_id  TEXT,
  error                TEXT,
  queued_at            TEXT,
  sent_at              TEXT,
  delivered_at         TEXT,
  failed_at            TEXT,
  first_clicked_at     TEXT,
  click_count          INTEGER NOT NULL DEFAULT 0,
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (campaign_id, guardian_id, kind)
);
CREATE INDEX idx_messages_queue    ON messages(status, next_attempt_at);
CREATE INDEX idx_messages_provider ON messages(provider_message_id);

CREATE TABLE clicks (
  id          INTEGER PRIMARY KEY,
  message_id  INTEGER NOT NULL REFERENCES messages(id),
  clicked_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  is_bot      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE review_snapshots (
  id            INTEGER PRIMARY KEY,
  taken_at      TEXT NOT NULL,
  review_count  INTEGER NOT NULL,
  rating        REAL,
  source        TEXT NOT NULL CHECK (source IN ('manual','places_api'))
);

CREATE TABLE audit_log (
  id          INTEGER PRIMARY KEY,
  at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL,
  entity      TEXT,
  entity_id   INTEGER,
  details     TEXT
);
