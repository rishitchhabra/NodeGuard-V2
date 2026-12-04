// SQLite storage (Node's built-in node:sqlite, no native modules to compile).
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- A group of sections, e.g. "Class 10" holding 10-A … 10-D. Rules and content can target a whole group.
CREATE TABLE IF NOT EXISTS class_groups (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at INTEGER NOT NULL
);

-- A "class" (shown as "section" when it has a group) is a group of boards (e.g. 10-A). Boards move between classes; the board itself is permanent.
CREATE TABLE IF NOT EXISTS classes (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  description TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

-- uid = hidden internal id (never changes). board_id = human ID typed at setup (editable, audited).
CREATE TABLE IF NOT EXISTS boards (
  uid TEXT PRIMARY KEY,
  board_id TEXT NOT NULL UNIQUE COLLATE NOCASE,
  location TEXT NOT NULL DEFAULT '',
  class_id INTEGER REFERENCES classes(id) ON DELETE SET NULL,
  key_hash TEXT NOT NULL,
  manufacturer TEXT, model TEXT, android_version TEXT, sdk INTEGER, agent_version TEXT,
  device_owner INTEGER NOT NULL DEFAULT 0,
  enrolled_at INTEGER NOT NULL,
  last_seen INTEGER,
  status_json TEXT NOT NULL DEFAULT '{}'
);

-- Website rules. scope: global | group | class | board. scope_id: '' | group id | class id | board uid.
-- action: block | allow (allow = exception that overrides a less specific block).
CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY,
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL DEFAULT '',
  domain TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT 'block',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  created_by TEXT,
  UNIQUE(scope, scope_id, domain)
);

-- class_id is stamped at the time of use so year-end class changes never rewrite history.
CREATE TABLE IF NOT EXISTS usage_sessions (
  id INTEGER PRIMARY KEY,
  board_uid TEXT NOT NULL REFERENCES boards(uid) ON DELETE CASCADE,
  class_id INTEGER,
  uid TEXT NOT NULL,
  package TEXT NOT NULL,
  label TEXT,
  start_ts INTEGER NOT NULL,
  end_ts INTEGER NOT NULL,
  UNIQUE(board_uid, uid)
);
CREATE INDEX IF NOT EXISTS ix_usage_board_time ON usage_sessions(board_uid, start_ts);
CREATE INDEX IF NOT EXISTS ix_usage_time ON usage_sessions(start_ts);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  board_uid TEXT NOT NULL REFERENCES boards(uid) ON DELETE CASCADE,
  class_id INTEGER,
  uid TEXT NOT NULL,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  package TEXT,
  detail TEXT,
  UNIQUE(board_uid, uid)
);
CREATE INDEX IF NOT EXISTS ix_events_board_time ON events(board_uid, ts);
CREATE INDEX IF NOT EXISTS ix_events_type_time ON events(type, ts);

CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  mime TEXT NOT NULL,
  uploaded_at INTEGER NOT NULL,
  uploaded_by TEXT
);

-- scope: all | class | board
CREATE TABLE IF NOT EXISTS assignments (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL DEFAULT '',
  folder TEXT NOT NULL DEFAULT '',
  open_on_arrival INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  created_by TEXT
);

CREATE TABLE IF NOT EXISTS delivery (
  assignment_id INTEGER NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
  board_uid TEXT NOT NULL REFERENCES boards(uid) ON DELETE CASCADE,
  state TEXT NOT NULL,
  progress INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (assignment_id, board_uid)
);

CREATE TABLE IF NOT EXISTS commands (
  id INTEGER PRIMARY KEY,
  board_uid TEXT NOT NULL REFERENCES boards(uid) ON DELETE CASCADE,
  type TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  result TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  sent_at INTEGER,
  done_at INTEGER,
  created_by TEXT
);
CREATE INDEX IF NOT EXISTS ix_commands_board ON commands(board_uid, status);

-- Teachers who upload from their phone (QR on the board). is_new = typed in by a teacher, not yet checked by a handler.
CREATE TABLE IF NOT EXISTS teachers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  is_new INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  created_by TEXT
);
-- A teacher's own files (stored in the files table, kept out of the handler's library).
CREATE TABLE IF NOT EXISTS teacher_files (
  file_id INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
  teacher_id INTEGER NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
  board_uid TEXT,
  uploaded_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_teacher_files_teacher ON teacher_files(teacher_id);

-- Versions of the board app uploaded for remote updates (the APK itself lives in the files table).
CREATE TABLE IF NOT EXISTS releases (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  version_code INTEGER NOT NULL UNIQUE,
  version_name TEXT NOT NULL DEFAULT '',
  uploaded_at INTEGER NOT NULL,
  uploaded_by TEXT
);
-- The update each board should install. mode: idle | after | now. state: pending, downloading, ready, waiting_tap,
-- installing, failed, done. Done rows stay as history until the next rollout to that board.
CREATE TABLE IF NOT EXISTS board_updates (
  board_uid TEXT PRIMARY KEY REFERENCES boards(uid) ON DELETE CASCADE,
  release_id INTEGER NOT NULL REFERENCES releases(id) ON DELETE CASCADE,
  mode TEXT NOT NULL DEFAULT 'idle',
  at_minute INTEGER,
  state TEXT NOT NULL DEFAULT 'pending',
  progress INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  from_version TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY,
  ts INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS ix_audit_ts ON audit(ts);

-- Subjects: a group's master list (group_id), or a section's own list when it has no group (class_id).
CREATE TABLE IF NOT EXISTS subjects (
  id INTEGER PRIMARY KEY,
  group_id INTEGER REFERENCES class_groups(id) ON DELETE CASCADE,
  class_id INTEGER REFERENCES classes(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
-- Every group subject is mapped to every section, except the pairs listed here ("un-mapped").
CREATE TABLE IF NOT EXISTS subject_off (
  class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  subject_id INTEGER NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  PRIMARY KEY (class_id, subject_id)
);
-- Folders the admin creates inside a subject (nested via parent_id). Shown on boards even when empty.
CREATE TABLE IF NOT EXISTS subject_folders (
  id INTEGER PRIMARY KEY,
  subject_id INTEGER NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  parent_id INTEGER REFERENCES subject_folders(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  // Columns added after the first release (ALTER fails harmlessly when they already exist).
  for (const sql of ['ALTER TABLE boards ADD COLUMN agent_build INTEGER',
    'ALTER TABLE classes ADD COLUMN group_id INTEGER REFERENCES class_groups(id) ON DELETE SET NULL',
    'ALTER TABLE boards ADD COLUMN brand TEXT',
    'ALTER TABLE assignments ADD COLUMN subject_id INTEGER REFERENCES subjects(id) ON DELETE CASCADE',
    'ALTER TABLE assignments ADD COLUMN folder_id INTEGER REFERENCES subject_folders(id) ON DELETE CASCADE']) {
    try { db.exec(sql); } catch {}
  }

  db.tx = (fn) => {
    db.exec('BEGIN');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };

  const getS = db.prepare('SELECT value FROM settings WHERE key = ?');
  const setS = db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  db.getSetting = (k, def = null) => getS.get(k)?.value ?? def;
  db.setSetting = (k, v) => setS.run(k, String(v));

  const auditStmt = db.prepare('INSERT INTO audit(ts, actor, action, target, detail) VALUES(?, ?, ?, ?, ?)');
  db.audit = (actor, action, target = '', detail = '') =>
    auditStmt.run(Date.now(), actor, action, String(target ?? ''), typeof detail === 'string' ? detail : JSON.stringify(detail));

  return db;
}
