// SQLite (node:sqlite, synchronous). JSON columns are stored as TEXT and
// (de)serialized by the repo helpers in lib/repo.ts. Files (builds, rrweb
// chunks, audio) live under DATA_DIR — see lib/paths.ts.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import { paths } from './lib/paths.ts';

fs.mkdirSync(paths.root, { recursive: true });

export const db = new DatabaseSync(paths.dbFile);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

const MIGRATIONS: string[] = [
  /* 1 */ `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE auth_sessions (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE studies (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE protocols (
    id TEXT PRIMARY KEY,
    study_id TEXT NOT NULL REFERENCES studies(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    protocol TEXT NOT NULL,            -- JSON Protocol
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE apps (
    id TEXT PRIMARY KEY,
    study_id TEXT NOT NULL REFERENCES studies(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    source_kind TEXT NOT NULL,         -- upload | url | git
    source_url TEXT,
    framework TEXT NOT NULL DEFAULT 'unknown',
    status TEXT NOT NULL DEFAULT 'queued',
    error TEXT,
    url TEXT,
    instrumented INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE variants (
    id TEXT PRIMARY KEY,
    study_id TEXT NOT NULL REFERENCES studies(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    protocol_id TEXT NOT NULL REFERENCES protocols(id) ON DELETE CASCADE,
    app_id TEXT REFERENCES apps(id) ON DELETE SET NULL,
    weight REAL NOT NULL DEFAULT 1,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE links (
    id TEXT PRIMARY KEY,
    study_id TEXT NOT NULL REFERENCES studies(id) ON DELETE CASCADE,
    token TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    variant_id TEXT REFERENCES variants(id) ON DELETE SET NULL,
    max_participants INTEGER,
    expires_at INTEGER,
    redirect_url TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    study_id TEXT NOT NULL REFERENCES studies(id) ON DELETE CASCADE,
    variant_id TEXT NOT NULL REFERENCES variants(id) ON DELETE CASCADE,
    link_id TEXT REFERENCES links(id) ON DELETE SET NULL,
    secret TEXT NOT NULL,
    participant_code TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'created',
    consent TEXT,                      -- JSON ConsentRecord
    device TEXT,                       -- JSON DeviceInfo
    url_params TEXT NOT NULL DEFAULT '{}',
    step_order TEXT NOT NULL DEFAULT '[]',
    steps TEXT NOT NULL DEFAULT '[]',  -- JSON Step[] snapshot (protocol may change later)
    protocol_snapshot TEXT,            -- JSON Protocol snapshot
    preview INTEGER NOT NULL DEFAULT 0,
    gaze_error_px REAL,
    started_at INTEGER,
    ended_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX sessions_study ON sessions(study_id);
  CREATE TABLE events (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    t INTEGER NOT NULL,
    at INTEGER NOT NULL,
    step_id TEXT,
    data TEXT NOT NULL,                -- JSON
    PRIMARY KEY (session_id, seq)
  );
  CREATE INDEX events_kind ON events(session_id, kind);
  CREATE TABLE task_results (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    step_id TEXT NOT NULL,
    outcome TEXT NOT NULL,
    source TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    evidence TEXT,
    PRIMARY KEY (session_id, step_id)
  );
  CREATE TABLE answers (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    step_id TEXT NOT NULL,
    question_id TEXT NOT NULL,
    text TEXT,
    value REAL,
    choices TEXT,                      -- JSON string[]
    source TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (session_id, step_id, question_id)
  );
  CREATE TABLE syntheses (
    id TEXT PRIMARY KEY,
    study_id TEXT NOT NULL REFERENCES studies(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    model TEXT NOT NULL,
    data TEXT NOT NULL                 -- JSON Synthesis (summary + insights + sessionCount)
  );
  CREATE TABLE notes (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    t INTEGER NOT NULL,
    text TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL
  );
  `,
  /* 2 */ `ALTER TABLE variants ADD COLUMN app_params TEXT NOT NULL DEFAULT '';`,
  /* 3 */ `ALTER TABLE answers ADD COLUMN declined INTEGER NOT NULL DEFAULT 0;`,
  /* 4 */ `ALTER TABLE answers ADD COLUMN wording TEXT;`,
  /* 5 consent forms + participant info */ `
  ALTER TABLE studies ADD COLUMN consent_form TEXT;      -- JSON ConsentForm (document text, version, fields, checks)
  CREATE TABLE consent_documents (
    id TEXT PRIMARY KEY,
    study_id TEXT NOT NULL REFERENCES studies(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    text TEXT NOT NULL,                                  -- extracted plain text
    path TEXT NOT NULL,                                  -- original file on disk (DATA_DIR)
    created_at INTEGER NOT NULL
  );
  ALTER TABLE sessions ADD COLUMN participant_info TEXT; -- JSON Record<fieldId, value> collected at consent
  `,
  /* 6 billing */ `
  CREATE TABLE billing_accounts (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    stripe_customer_id TEXT UNIQUE,
    subscription_id TEXT,
    plan TEXT NOT NULL DEFAULT 'free',
    status TEXT NOT NULL DEFAULT 'none',                 -- none | trialing | active | past_due | canceled | incomplete
    current_period_end INTEGER,
    updated_at INTEGER NOT NULL,
    current_period_start INTEGER,
    trial_end INTEGER,
    cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
    past_due_since INTEGER,                              -- start of the payment grace period
    spend_cap_cents INTEGER,                             -- optional hard monthly limit set by the researcher
    had_subscription INTEGER NOT NULL DEFAULT 0,         -- free trial is offered once
    last_event_at INTEGER                                -- Stripe event.created of the last subscription sync (stale-event guard)
  );
  CREATE TABLE usage_events (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id TEXT,
    kind TEXT NOT NULL,                                  -- e.g. voice_minutes
    quantity REAL NOT NULL,
    at INTEGER NOT NULL,
    reported_at INTEGER,                                 -- when sent to Stripe meter events
    skipped TEXT,                                        -- not billable: trial | no_customer | expired
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER,
    last_error TEXT,
    UNIQUE (session_id, kind)
  );
  CREATE INDEX usage_events_pending ON usage_events(reported_at, skipped);
  CREATE INDEX usage_events_user ON usage_events(user_id, at);
  CREATE TABLE stripe_events (id TEXT PRIMARY KEY, type TEXT NOT NULL, received_at INTEGER NOT NULL);
  ALTER TABLE sessions ADD COLUMN voice_started_at INTEGER; -- first realtime-token mint (start of metered voice time)
  ALTER TABLE sessions ADD COLUMN voice_last_seen_at INTEGER; -- server time of the last participant activity after voice started
  `,
  /* 7 Sign in with Google */ `
  ALTER TABLE users ADD COLUMN google_sub TEXT;            -- Google account id (ID token "sub"); NULL until linked
  ALTER TABLE users ADD COLUMN avatar_url TEXT;            -- Google profile picture (https URL)
  CREATE UNIQUE INDEX users_google_sub ON users(google_sub); -- SQLite can't ADD COLUMN ... UNIQUE; NULLs don't collide
  `,
  /* 8 Task assistance ladder + 2/1/0 completion score */ `
  ALTER TABLE task_results ADD COLUMN completion_score INTEGER; -- 2 independent, 1 after general prompts, 0 direct cue / fail
  ALTER TABLE task_results ADD COLUMN assistance TEXT;          -- JSON {general, direct}: assistance prompts given
  UPDATE task_results SET completion_score = CASE outcome WHEN 'success' THEN 2 WHEN 'partial' THEN 1 ELSE 0 END,
    assistance = '{"general":0,"direct":0}';
  `,
  /* 9 Indexes for the hot lookups and for foreign-key cascades (SQLite does not index FK child columns) */ `
  CREATE INDEX IF NOT EXISTS sessions_link ON sessions(link_id);       -- participant-limit count on every link load
  CREATE INDEX IF NOT EXISTS sessions_variant ON sessions(variant_id); -- balanced variant assignment
  CREATE INDEX IF NOT EXISTS studies_owner ON studies(owner_id);
  CREATE INDEX IF NOT EXISTS protocols_study ON protocols(study_id);
  CREATE INDEX IF NOT EXISTS apps_study ON apps(study_id);
  CREATE INDEX IF NOT EXISTS variants_study ON variants(study_id);
  CREATE INDEX IF NOT EXISTS links_study ON links(study_id);
  CREATE INDEX IF NOT EXISTS notes_session ON notes(session_id);
  CREATE INDEX IF NOT EXISTS auth_sessions_user ON auth_sessions(user_id);
  CREATE INDEX IF NOT EXISTS auth_sessions_expiry ON auth_sessions(expires_at);
  `,
  /* 10 Voice usage in segments: a session that comes back after its usage was recorded (idle sweep) is billed again
        for the new stretch. UNIQUE(session_id, kind) becomes UNIQUE(session_id, kind, segment); SQLite cannot alter a
        table constraint, so the table is rebuilt (rows keep their ids: they are Stripe idempotency keys). */ `
  CREATE TABLE usage_events_v2 (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id TEXT,
    kind TEXT NOT NULL,
    quantity REAL NOT NULL,
    at INTEGER NOT NULL,
    reported_at INTEGER,
    skipped TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER,
    last_error TEXT,
    segment INTEGER NOT NULL DEFAULT 0,                  -- sessions.voice_segment the row bills
    UNIQUE (session_id, kind, segment)
  );
  INSERT INTO usage_events_v2 (id, user_id, session_id, kind, quantity, at, reported_at, skipped, attempts, next_attempt_at, last_error)
    SELECT id, user_id, session_id, kind, quantity, at, reported_at, skipped, attempts, next_attempt_at, last_error FROM usage_events;
  DROP TABLE usage_events;
  ALTER TABLE usage_events_v2 RENAME TO usage_events;
  CREATE INDEX usage_events_pending ON usage_events(reported_at, skipped);
  CREATE INDEX usage_events_user ON usage_events(user_id, at);
  ALTER TABLE sessions ADD COLUMN voice_segment INTEGER NOT NULL DEFAULT 0; -- current metered stretch; voice_started_at is its start
  `,
  // 11 — view-only share links for one session (anyone with the link; revocable)
  `
  CREATE TABLE session_shares (
    token TEXT PRIMARY KEY,
    session_id TEXT NOT NULL UNIQUE,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,
  // 12 — "Finish early": the participant ended a session before its last step and kept the data (status stays 'completed')
  `ALTER TABLE sessions ADD COLUMN ended_early INTEGER NOT NULL DEFAULT 0;`,
  // 13 — personal "continue" links: let a participant pick an unfinished session back up in any browser
  `
  CREATE TABLE session_resume_links (
    token TEXT PRIMARY KEY,
    session_id TEXT NOT NULL UNIQUE,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  `,
  // 14 — assign a variant from the participant's own ranking (e.g. the topic they know "middle" well)
  `
  ALTER TABLE studies ADD COLUMN assignment TEXT;  -- AssignmentRule JSON, null = balanced random
  ALTER TABLE sessions ADD COLUMN assignment TEXT; -- SessionAssignment JSON
  `,
  // 15 — human-moderated sessions: a link mode, the study's moderator-console link, and the command
  //      queue from the console to the participant's page
  `
  ALTER TABLE links ADD COLUMN mode TEXT NOT NULL DEFAULT 'ai';        -- 'ai' | 'moderated'
  ALTER TABLE sessions ADD COLUMN moderated INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE studies ADD COLUMN moderator_token TEXT;
  CREATE UNIQUE INDEX studies_moderator_token ON studies(moderator_token) WHERE moderator_token IS NOT NULL;
  CREATE TABLE session_commands (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    command TEXT NOT NULL,             -- ModeratorCommand JSON
    created_at INTEGER NOT NULL,
    delivered_at INTEGER
  );
  CREATE INDEX session_commands_session ON session_commands(session_id, id);
  `,
];

db.exec('CREATE TABLE IF NOT EXISTS _migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
const applied = new Set((db.prepare('SELECT version FROM _migrations').all() as { version: number }[]).map((r) => r.version));
MIGRATIONS.forEach((sql, i) => {
  const version = i + 1;
  if (applied.has(version)) return;
  db.exec('BEGIN');
  try {
    db.exec(sql);
    db.prepare('INSERT INTO _migrations (version, applied_at) VALUES (?, ?)').run(version, Date.now());
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
});

/** Run fn inside a transaction. */
export function tx<T>(fn: () => T): T {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export const json = {
  parse<T>(s: unknown, fallback: T): T {
    if (typeof s !== 'string' || !s) return fallback;
    try {
      return JSON.parse(s) as T;
    } catch {
      return fallback;
    }
  },
  str(v: unknown): string {
    return JSON.stringify(v ?? null);
  },
};
