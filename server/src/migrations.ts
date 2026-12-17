// migrations.ts: every table of the database, as a numbered list of upgrades (run by migrate.ts from db.ts).
//
// Where each table is created, and which module owns it:
//   v1  users, sessions (auth.ts, accounts.ts), classes, class_students (db.ts, routes.ts), settings (config.ts),
//       directory_students (directory.ts)
//   v2  users: local-account columns (accounts.ts)
//   v3  seen_students (students.ts)                 v4  activity_log (activity.ts)
//   v5  devices, class_devices, join_codes (devices.ts)
//   v6  rule_sets (rulesets.ts)                     v7  rule_sets: options + "open" mode
//   v8  device_tokens (security.ts), concerning_log (concerning.ts)
//   v9  chat_log (chat.ts)
//   v10 web filter: users gains the "filter" role; filter_policies, filter_groups, filter_group_members,
//       filter_students, filter_lists, filter_log, filter_events, filter_visits, filter_searches (filtering.ts)
//   v11 online_lists, online_list_domains (online-lists.ts)
//   v12 unblock_requests (unblock.ts)
//   v13 concerning_sources (concerning.ts, imported safety-alert word lists)
//   v14 screenshots (screenshots.ts, teacher-taken pictures of a student's screen, with who/when/why)
//   v15 extension_reports (extversions.ts)         v16 classes.copied_from (routes.ts, class sent to a sub)
//   v17 class_groups (groups.ts, groups of students inside a class)
//   v18 concerning_ai_batches (ai-check.ts, what the AI check of student searches sent and got back)
//   v19 online_hits (online-lists.ts, sites on online lists that Chromebooks ran into, shared with every Chromebook)
//   v20 users.watch_only (index.ts)                v21 counselor role, alert_reviews (counselor.ts)
//   v22 ai_prompts, concerning_log.prompt_id (prompts.ts, what students send to AI chatbots, off by default)
//   v23 alert_email_prefs, alert_email_queue (alert-email.ts)
//   v24 email indexes on ai_prompts and filter_searches (records.ts, the kept histories)
//
// Note on comments inside old migrations: they describe the database as it was when that migration shipped. For
// example v2 says a local username never contains "@"; today local accounts use an email address as the username
// (password.ts, checkUsername). The current truth is in the code that uses the tables.
//
// Adding a table or column: append { version: N+1, name, up } at the end, run the tests (migrate.test.ts checks the
// numbering), and update the list above.

import type { Migration } from "./migrate.js";

/**
 * The full history of the database structure, oldest first. To change the schema, append a new entry;
 * never edit or reorder an existing one (see migrate.ts).
 */
export const migrations: Migration[] = [
  {
    version: 1,
    name: "baseline (Alpha 1 schema)",
    // Uses IF NOT EXISTS so installs created before migrations existed (version 0 but already full of data)
    // are adopted as-is instead of being rebuilt.
    up: (db) =>
      db.exec(`
CREATE TABLE IF NOT EXISTS users (
  email      TEXT PRIMARY KEY,
  name       TEXT,
  role       TEXT NOT NULL CHECK (role IN ('teacher','admin')),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  email      TEXT NOT NULL REFERENCES users(email) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS classes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  period      TEXT,
  owner_email TEXT NOT NULL REFERENCES users(email),
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS class_students (
  class_id      INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  student_email TEXT NOT NULL,
  PRIMARY KEY (class_id, student_email)
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Students pulled from Google Admin org units. Rows are never deleted, only deactivated.
CREATE TABLE IF NOT EXISTS directory_students (
  email     TEXT PRIMARY KEY,
  name      TEXT,
  ou_path   TEXT NOT NULL,
  active    INTEGER NOT NULL DEFAULT 1,
  synced_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dirstu_ou ON directory_students (ou_path);
`),
  },
  {
    version: 2,
    name: "local accounts (username + password) and optional Google link",
    // The `email` column stays the account's unique id everywhere (classes, sessions, ...). For an account made
    // from a Google address it is that address; for a local account it is the username (which can never contain "@").
    up: (db) =>
      db.exec(`
ALTER TABLE users ADD COLUMN username TEXT;
ALTER TABLE users ADD COLUMN password_hash TEXT;
ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN failed_logins INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN locked_until INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN google_email TEXT;

-- Every existing account came from Google sign-in, so its id is its Google address.
UPDATE users SET google_email = email WHERE instr(email, '@') > 0;

CREATE UNIQUE INDEX idx_users_username ON users (username) WHERE username IS NOT NULL;
CREATE UNIQUE INDEX idx_users_google ON users (google_email) WHERE google_email IS NOT NULL;
`),
  },
  {
    version: 3,
    name: "students discovered when the extension connects",
    // One row per student account the extension has reported, whether or not a roster or Google sync exists.
    // grp is the optional label the extension reports from its managed policy (for example "Grade 7").
    up: (db) =>
      db.exec(`
CREATE TABLE seen_students (
  email      TEXT PRIMARY KEY,
  grp        TEXT NOT NULL DEFAULT '',
  first_seen INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL
);
CREATE INDEX idx_seen_grp ON seen_students (grp);
`),
  },
  {
    version: 4,
    name: "activity log (who did what, when)",
    // One row per action: locks, website rules, pushed pages, messages, closed tabs, ended classes, account and
    // settings changes, and students reaching a blocked site. actor is an account id or (for blocked sites) a
    // student email. class_name is copied so the log still reads well after a class is deleted.
    up: (db) =>
      db.exec(`
CREATE TABLE activity_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         INTEGER NOT NULL,
  actor      TEXT NOT NULL,
  action     TEXT NOT NULL,
  class_id   INTEGER,
  class_name TEXT,
  target     TEXT NOT NULL DEFAULT '',
  detail     TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_activity_at ON activity_log (at);
CREATE INDEX idx_activity_class ON activity_log (class_id, at);
`),
  },
  {
    version: 5,
    name: "Chromebooks in classes, and join codes",
    // devices: every Chromebook the extension has identified (Google Admin's device ID, or "local-..." on an
    // unmanaged test machine), with what Google Admin knows about it and a name a teacher can give it.
    // class_devices: Chromebooks tied to a class ("whoever is on these, this class can see them").
    // join_codes: short codes a teacher puts up; typed into the extension, they add the student (kind 'students')
    // or the Chromebook (kind 'devices') to the class. One code per class and kind at a time.
    up: (db) =>
      db.exec(`
CREATE TABLE devices (
  device_id  TEXT PRIMARY KEY,
  name       TEXT,
  serial     TEXT,
  asset_id   TEXT,
  location   TEXT,
  last_email TEXT,
  first_seen INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL
);
CREATE TABLE class_devices (
  class_id  INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  added_at  INTEGER NOT NULL,
  PRIMARY KEY (class_id, device_id)
);
CREATE INDEX idx_classdev_device ON class_devices (device_id);
CREATE TABLE join_codes (
  code       TEXT PRIMARY KEY,
  class_id   INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('students', 'devices')),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE (class_id, kind)
);
`),
  },
  {
    version: 6,
    name: "Saved website rule sets",
    // owner_email NULL = shared with every teacher (made by an admin). The two starting sets are only examples:
    // an admin or teacher edits the site lists to match the school.
    up: (db) => {
      db.exec(`
CREATE TABLE rule_sets (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  mode        TEXT NOT NULL CHECK (mode IN ('allow', 'block')),
  sites       TEXT NOT NULL,
  owner_email TEXT,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX idx_rulesets_owner ON rule_sets (owner_email);
`);
      const ins = db.prepare("INSERT INTO rule_sets (name, mode, sites, owner_email, updated_at) VALUES (?, ?, ?, NULL, ?)");
      ins.run("Testing (only allow these)", "allow", JSON.stringify(["docs.google.com","drive.google.com","classroom.google.com","forms.google.com","accounts.google.com","gstatic.com","googleusercontent.com"]), Date.now());
      ins.run("Research (block distractions)", "block", JSON.stringify(["youtube.com","tiktok.com","instagram.com","facebook.com","snapchat.com","x.com","twitter.com","reddit.com","twitch.tv","discord.com","roblox.com","poki.com","coolmathgames.com","netflix.com"]), Date.now());
    },
  },
  {
    version: 7,
    name: "Rule sets get options (one tab only, mute) and a no-site-limits mode",
    up: (db) => {
      db.exec(`
ALTER TABLE rule_sets ADD COLUMN options TEXT NOT NULL DEFAULT '{}';
UPDATE rule_sets SET options = '{"oneTab":true,"mute":true}' WHERE owner_email IS NULL AND name LIKE 'Testing%';
`);
      // The CHECK on mode only allowed allow/block; rebuild the table so "open" is allowed too.
      db.exec(`
CREATE TABLE rule_sets_new (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  mode        TEXT NOT NULL CHECK (mode IN ('allow', 'block', 'open')),
  sites       TEXT NOT NULL,
  options     TEXT NOT NULL DEFAULT '{}',
  owner_email TEXT,
  updated_at  INTEGER NOT NULL
);
INSERT INTO rule_sets_new (id, name, mode, sites, options, owner_email, updated_at)
  SELECT id, name, mode, sites, options, owner_email, updated_at FROM rule_sets;
DROP TABLE rule_sets;
ALTER TABLE rule_sets_new RENAME TO rule_sets;
CREATE INDEX idx_rulesets_owner ON rule_sets (owner_email);
`);
      // Example for essays: edit the sites to match your school.
      db.prepare("INSERT INTO rule_sets (name, mode, sites, options, owner_email, updated_at) VALUES (?, 'allow', ?, ?, NULL, ?)")
        .run("Essay (Canvas + Google Docs)", JSON.stringify(["instructure.com", "docs.google.com", "drive.google.com", "accounts.google.com", "gstatic.com", "googleusercontent.com"]),
          JSON.stringify({ oneTab: false, mute: false }), Date.now());
    },
  },
  {
    version: 8,
    name: "Device keys and the concerning-content log",
    // device_tokens: one private key per registered Chromebook (only a hash is stored). Used instead of the shared
    // student key once an admin turns device keys on.
    // concerning_log: what the extension flagged as concerning content. Only admins can read it; old rows are pruned.
    up: (db) =>
      db.exec(`
CREATE TABLE device_tokens (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  device_id  TEXT NOT NULL,
  hw         TEXT NOT NULL DEFAULT '',
  email      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX idx_devtok_device ON device_tokens (device_id);
CREATE TABLE concerning_log (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       INTEGER NOT NULL,
  email    TEXT NOT NULL,
  class_id INTEGER,
  category TEXT NOT NULL,
  term     TEXT NOT NULL,
  source   TEXT NOT NULL,
  url      TEXT NOT NULL DEFAULT '',
  title    TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_concern_at ON concerning_log (at);
`),
  },
  {
    version: 9,
    name: "Message log",
    // chat_log: every message between a teacher and a student (both directions). Only admins can read it; old rows
    // are pruned after the number of days set in Settings.
    up: (db) =>
      db.exec(`
CREATE TABLE chat_log (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       INTEGER NOT NULL,
  student  TEXT NOT NULL,
  teacher  TEXT NOT NULL DEFAULT '',
  sender   TEXT NOT NULL,
  class_id INTEGER,
  text     TEXT NOT NULL
);
CREATE INDEX idx_chatlog_at ON chat_log (at);
CREATE INDEX idx_chatlog_student ON chat_log (student, at);
`),
  },
  {
    version: 10,
    name: "Web filter: filter-admin role, policies, groups, student exceptions, logs",
    // A third account role ("filter") that only reaches the Filters page. SQLite can't change a CHECK constraint in
    // place, so the users table is rebuilt with the same columns (db.ts runs migrations with foreign keys off, so
    // sessions and classes that point at users are left alone).
    // filter_policies: the school default (scope 'default') and one row per org unit path ('ou') or policy label
    //   ('label'). settings is a JSON FilterLayer (see filtering.ts).
    // filter_groups + filter_group_members: named groups that loosen or tighten the filter; a member can have an
    //   end date.
    // filter_students: a per-student exception with a required reason and an optional end date.
    // filter_lists: the school's own site lists (used like the built-in categories).
    // filter_log: who changed what on the Filters page. filter_events: blocked tries and bypass attempts.
    up: (db) => {
      const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get() as { sql: string };
      const check = /CHECK\s*\(\s*role\s+IN\s*\([^)]*\)\s*\)/i;
      if (!check.test(row.sql)) throw new Error("users table has an unexpected shape");
      const createNew = row.sql
        .replace(check, "CHECK (role IN ('teacher','admin','filter'))")
        .replace(/^CREATE TABLE\s+(IF NOT EXISTS\s+)?("?users"?)/i, "CREATE TABLE users_new");
      const indexes = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'users' AND sql IS NOT NULL").all() as { sql: string }[]).map((r) => r.sql);
      db.exec(createNew);
      db.exec("INSERT INTO users_new SELECT * FROM users; DROP TABLE users; ALTER TABLE users_new RENAME TO users;");
      for (const sql of indexes) db.exec(sql);
      db.exec(`
CREATE TABLE filter_policies (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  scope      TEXT NOT NULL CHECK (scope IN ('default', 'ou', 'label')),
  target     TEXT NOT NULL DEFAULT '',
  settings   TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  UNIQUE (scope, target)
);
CREATE TABLE filter_groups (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('looser', 'stricter')),
  reason     TEXT NOT NULL DEFAULT '',
  settings   TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT ''
);
CREATE TABLE filter_group_members (
  group_id   INTEGER NOT NULL REFERENCES filter_groups(id) ON DELETE CASCADE,
  email      TEXT NOT NULL,
  added_at   INTEGER NOT NULL,
  added_by   TEXT NOT NULL DEFAULT '',
  expires_at INTEGER,
  PRIMARY KEY (group_id, email)
);
CREATE INDEX idx_fgm_email ON filter_group_members (email);
CREATE TABLE filter_students (
  email      TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('looser', 'stricter')),
  reason     TEXT NOT NULL,
  settings   TEXT NOT NULL DEFAULT '{}',
  expires_at INTEGER,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT ''
);
CREATE TABLE filter_lists (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  sites       TEXT NOT NULL DEFAULT '[]',
  updated_at  INTEGER NOT NULL
);
CREATE TABLE filter_log (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  at     INTEGER NOT NULL,
  actor  TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_filterlog_at ON filter_log (at);
CREATE TABLE filter_events (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  at     INTEGER NOT NULL,
  email  TEXT NOT NULL,
  kind   TEXT NOT NULL,
  host   TEXT NOT NULL DEFAULT '',
  url    TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_filterev_at ON filter_events (at);
CREATE INDEX idx_filterev_email ON filter_events (email, at);
CREATE INDEX idx_filterev_host ON filter_events (kind, host);
-- Sites students opened, counted per day across the whole school (no student names), so a filter admin can see
-- what is used and spot sites that should or shouldn't be blocked. Only kept while "Count sites visited" is on.
CREATE TABLE filter_visits (
  day  TEXT NOT NULL,
  host TEXT NOT NULL,
  n    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, host)
);
-- What students searched for (only while "Record student searches" is on).
CREATE TABLE filter_searches (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  at     INTEGER NOT NULL,
  email  TEXT NOT NULL,
  engine TEXT NOT NULL,
  query  TEXT NOT NULL
);
CREATE INDEX idx_filtersearch_at ON filter_searches (at);
`);
      // The school default: SafeSearch and YouTube restricted mode on, sites opened by IP address blocked, VPN/proxy
      // extensions turned off. The "Always blocked" list (which not even a teacher's class mode can open) starts with
      // the bypass-tools list. Filtering as a whole stays OFF until an admin switches it on (Filters page), so
      // upgrading never changes what students can reach by surprise.
      db.prepare("INSERT INTO filter_policies (scope, target, settings, updated_at, updated_by) VALUES ('default', '', ?, ?, 'setup')").run(
        JSON.stringify({ mode: "block", allow: [], block: [], categories: [], safeSearch: true, youtube: "moderate", blockIpUrls: true, blockDataUrls: true, closeIncognito: true, extensions: "vpn" }),
        Date.now(),
      );
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('filter.always', ?)").run(JSON.stringify({ sites: [], categories: ["bypass"] }));
    },
  },
  {
    version: 11,
    name: "Web filter: online block lists",
    // online_lists: the big category lists (UT1, HaGeZi, StevenBlack; see online-lists.ts) this school switched on.
    //   gen is the copy in use: a refresh writes gen + 1 next to it and switches over only when it is complete.
    // online_list_domains: their sites. Only looked up one host at a time, never sent to Chromebooks.
    up: (db) => {
      db.exec(`
CREATE TABLE online_lists (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  key        TEXT NOT NULL UNIQUE,
  enabled    INTEGER NOT NULL DEFAULT 0,
  count      INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER,
  status     TEXT NOT NULL DEFAULT 'off',
  error      TEXT NOT NULL DEFAULT '',
  gen        INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE online_list_domains (
  domain  TEXT NOT NULL,
  list_id INTEGER NOT NULL,
  gen     INTEGER NOT NULL,
  PRIMARY KEY (domain, list_id, gen)
) WITHOUT ROWID;
CREATE INDEX idx_online_domains_list ON online_list_domains (list_id, gen);
`);
    },
  },
  {
    version: 12,
    name: "Unblock requests from students",
    // A student asks for a blocked site from the block page. In class it goes to the teacher first (status
    // 'teacher'); the teacher's yes opens it for the lesson and can pass it on to the admins for the whole school
    // (status 'admin'). Out of class it goes straight to the admins. Kept as a record (who asked, who decided).
    up: (db) => {
      db.exec(`
CREATE TABLE unblock_requests (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  at             INTEGER NOT NULL,
  email          TEXT NOT NULL,
  url            TEXT NOT NULL,
  host           TEXT NOT NULL,
  reason         TEXT NOT NULL DEFAULT '',
  class_id       INTEGER,
  class_name     TEXT NOT NULL DEFAULT '',
  blocked_by     TEXT NOT NULL DEFAULT 'filter' CHECK (blocked_by IN ('filter', 'class')),
  status         TEXT NOT NULL CHECK (status IN ('teacher', 'admin', 'approved', 'denied', 'expired')),
  teacher_answer TEXT CHECK (teacher_answer IN ('student', 'class', 'no')),
  teacher        TEXT NOT NULL DEFAULT '',
  teacher_at     INTEGER,
  teacher_note   TEXT NOT NULL DEFAULT '',
  forwarded      INTEGER NOT NULL DEFAULT 0,
  decision       TEXT CHECK (decision IN ('school', 'student', 'denied')),
  entry          TEXT NOT NULL DEFAULT '',
  decided_by     TEXT NOT NULL DEFAULT '',
  decided_at     INTEGER,
  note           TEXT NOT NULL DEFAULT '',
  told           INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX idx_unblock_status ON unblock_requests (status, at);
CREATE INDEX idx_unblock_email ON unblock_requests (email, at);
`);
    },
  },
  {
    version: 13,
    name: "Safety alerts: imported word lists",
    // Word lists an admin imports for the safety alerts (concerning.ts), from a web address (refreshed every night) or
    // pasted / uploaded once. Each adds its words to one list heading ("Self-harm", "Drugs"...).
    up: (db) => {
      db.exec(`
CREATE TABLE concerning_sources (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  category   TEXT NOT NULL,
  url        TEXT NOT NULL DEFAULT '',
  terms      TEXT NOT NULL DEFAULT '[]',
  count      INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER,
  status     TEXT NOT NULL DEFAULT 'ok',
  error      TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
`);
    },
  },
  {
    version: 14,
    name: "Screenshots of students' screens",
    // One row per screenshot a teacher takes (screenshots.ts). The picture itself is a file under DATA_DIR/screenshots;
    // class_name is copied in so the record still reads right after a class is renamed or deleted.
    up: (db) => {
      db.exec(`
CREATE TABLE screenshots (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  taken_at   INTEGER NOT NULL,
  teacher    TEXT NOT NULL,
  student    TEXT NOT NULL,
  class_id   INTEGER,
  class_name TEXT NOT NULL DEFAULT '',
  url        TEXT NOT NULL DEFAULT '',
  title      TEXT NOT NULL DEFAULT '',
  file       TEXT NOT NULL DEFAULT '',
  bytes      INTEGER NOT NULL DEFAULT 0,
  sha256     TEXT NOT NULL DEFAULT '',
  note       TEXT NOT NULL DEFAULT '',
  note_at    INTEGER,
  note_by    TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_screenshots_student ON screenshots (student, taken_at);
CREATE INDEX idx_screenshots_taken ON screenshots (taken_at);
`);
    },
  },
  {
    version: 15,
    name: "Last extension version per student",
    // The last extension version each student's Chromebook reported and when (extversions.ts), so the admin's
    // Chromebooks table can list students who are offline right now and show who hasn't updated.
    up: (db) => {
      db.exec(`
CREATE TABLE extension_reports (
  email      TEXT PRIMARY KEY,
  version    TEXT NOT NULL,
  device_id  TEXT NOT NULL DEFAULT '',
  hw         TEXT NOT NULL DEFAULT '',
  first_seen INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL
);
`);
    },
  },
  {
    version: 16,
    name: "Class copies sent to a substitute",
    // A class a teacher sent to a sub (POST /api/classes/:id/send) remembers who it came from, so the sub's
    // dashboard can mark it as a copy and suggest deleting it when they're done.
    up: (db) => {
      db.exec(`ALTER TABLE classes ADD COLUMN copied_from TEXT;`);
    },
  },
  {
    version: 17,
    name: "Groups of students inside a class",
    // A teacher splits a class into groups (groups.ts): each has a name, a color for its border in the live view,
    // and its students (a JSON list of emails; a student is in at most one group of a class).
    up: (db) => {
      db.exec(`
CREATE TABLE class_groups (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id  INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  position  INTEGER NOT NULL DEFAULT 0,
  name      TEXT NOT NULL,
  color     TEXT NOT NULL,
  students  TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX idx_class_groups_class ON class_groups (class_id, position);
`);
    },
  },
  {
    version: 18,
    name: "AI check of student searches: a record of each batch sent",
    // ai-check.ts sends recorded searches (names removed) to an AI checker every 15 minutes. Each batch is kept so an
    // admin can see exactly what text left the server: sent = JSON list of the strings sent, in order.
    up: (db) => {
      db.exec(`
CREATE TABLE concerning_ai_batches (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        INTEGER NOT NULL,
  provider  TEXT NOT NULL,
  kind      TEXT NOT NULL DEFAULT 'batch',
  searches  INTEGER NOT NULL DEFAULT 0,
  sent      TEXT NOT NULL DEFAULT '[]',
  flagged   INTEGER NOT NULL DEFAULT 0,
  ms        INTEGER NOT NULL DEFAULT 0,
  error     TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_ai_batches_at ON concerning_ai_batches (at);
`);
    },
  },
  {
    version: 19,
    name: "Shared answers for online block lists",
    // online-lists.ts: each site a Chromebook was told is on an online list (domain only, no student), how often, and
    // when last. The most-hit ones are sent to every Chromebook ahead of time, so they're blocked on the first visit.
    up: (db) => {
      db.exec(`
CREATE TABLE online_hits (
  domain   TEXT PRIMARY KEY,
  list_id  INTEGER NOT NULL,
  hits     INTEGER NOT NULL DEFAULT 1,
  last_at  INTEGER NOT NULL
);
CREATE INDEX idx_online_hits_hits ON online_hits (hits DESC);
`);
    },
  },
  {
    version: 20,
    name: "Watch only for admins",
    // index.ts: an admin's live view starts in "watch only" (look, but change nothing on students' Chromebooks and
    // take no unblock requests or messages). 1 = on (the default), 0 = the admin turned on "Take control".
    // Only read for admin accounts; teachers always control their own classes.
    up: (db) => {
      db.exec("ALTER TABLE users ADD COLUMN watch_only INTEGER NOT NULL DEFAULT 1;");
    },
  },
  {
    version: 21,
    name: "Counselor role and handled alerts",
    // A fourth account role ("counselor") that only reaches the Alerts page (counselor.ts): concerning searches and
    // page titles, AI-check flags, and blocked tries on sensitive block lists. Same table rebuild as version 10.
    // alert_reviews: an alert someone marked handled. kind 'concern' points at concerning_log.id, 'blocked' at
    //   filter_events.id. One row per alert; marking it again replaces the note.
    up: (db) => {
      const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get() as { sql: string };
      const check = /CHECK\s*\(\s*role\s+IN\s*\([^)]*\)\s*\)/i;
      if (!check.test(row.sql)) throw new Error("users table has an unexpected shape");
      const createNew = row.sql
        .replace(check, "CHECK (role IN ('teacher','admin','filter','counselor'))")
        .replace(/^CREATE TABLE\s+(IF NOT EXISTS\s+)?("?users"?)/i, "CREATE TABLE users_new");
      const indexes = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'users' AND sql IS NOT NULL").all() as { sql: string }[]).map((r) => r.sql);
      db.exec(createNew);
      db.exec("INSERT INTO users_new SELECT * FROM users; DROP TABLE users; ALTER TABLE users_new RENAME TO users;");
      for (const sql of indexes) db.exec(sql);
      db.exec(`
CREATE TABLE alert_reviews (
  kind    TEXT NOT NULL CHECK (kind IN ('concern', 'blocked')),
  ref_id  INTEGER NOT NULL,
  by      TEXT NOT NULL,
  at      INTEGER NOT NULL,
  note    TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (kind, ref_id)
);
`);
    },
  },
  {
    version: 22,
    name: "AI chatbot prompts",
    // prompts.ts: a message a student sent on an AI chat site (ChatGPT, Claude, Gemini...), captured by the extension
    // when the student sends it, only while an admin has Settings -> Safety alerts -> AI chatbot prompts on (off by
    // default; schools must tell students and parents first). flagged = 1 once a word list or the AI check flagged it;
    // unflagged rows are deleted after prompts.keepDays days. concerning_log.prompt_id points a safety alert at its prompt.
    up: (db) => {
      db.exec(`
CREATE TABLE ai_prompts (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       INTEGER NOT NULL,
  email    TEXT NOT NULL,
  class_id INTEGER,
  site     TEXT NOT NULL,
  text     TEXT NOT NULL,
  flagged  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_ai_prompts_at ON ai_prompts (at);
ALTER TABLE concerning_log ADD COLUMN prompt_id INTEGER;
`);
    },
  },
  {
    version: 23,
    name: "Alert emails",
    // alert-email.ts: counselors and admins can get an email when a new alert shows up on the Alerts page. The email
    // names only how serious it is, the time and a link; student details stay behind the sign-in.
    // alert_email_prefs: one row per person who opened their email settings. which: 'all' or 'high'.
    //   timing: 'now', '15m' (at most one email every 15 minutes) or 'daily' (once a day at daily_at, "HH:MM").
    //   Quiet hours quiet_start..quiet_end ("HH:MM", may cross midnight) hold emails until they end.
    // alert_email_queue: alerts waiting to go out to one person (kind 'concern' -> concerning_log.id, 'blocked' ->
    //   filter_events.id). Rows are deleted once sent.
    up: (db) => {
      db.exec(`
CREATE TABLE alert_email_prefs (
  email       TEXT PRIMARY KEY,
  enabled     INTEGER NOT NULL DEFAULT 0,
  which       TEXT NOT NULL DEFAULT 'all' CHECK (which IN ('all', 'high')),
  timing      TEXT NOT NULL DEFAULT 'now' CHECK (timing IN ('now', '15m', 'daily')),
  daily_at    TEXT NOT NULL DEFAULT '07:00',
  quiet_on    INTEGER NOT NULL DEFAULT 0,
  quiet_start TEXT NOT NULL DEFAULT '20:00',
  quiet_end   TEXT NOT NULL DEFAULT '07:00',
  last_sent   INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT NOT NULL DEFAULT '',
  retry_at    INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE alert_email_queue (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_email TEXT NOT NULL,
  at         INTEGER NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('concern', 'blocked')),
  ref_id     INTEGER NOT NULL,
  high       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_alert_email_queue_user ON alert_email_queue (user_email);
`);
    },
  },
  {
    version: 24,
    name: "History lookups by student",
    // records.ts: admins search and export the kept search and AI chatbot history by student, so both get an email index.
    up: (db) => {
      db.exec(`
CREATE INDEX IF NOT EXISTS idx_ai_prompts_email ON ai_prompts (email, at);
CREATE INDEX IF NOT EXISTS idx_filtersearch_email ON filter_searches (email, at);
`);
    },
  },
  {
    version: 25,
    name: "Time-limited unblocks for one student",
    // unblock.ts: an admin's "allow for this student" now lasts a set time (1 hour by default) instead of being
    // written into the student's exception. The site stays open while expires_at is in the future (filtering.ts,
    // layersFor). Old approvals keep expires_at NULL: they were saved in the exception and are left there.
    up: (db) => {
      db.exec(`
ALTER TABLE unblock_requests ADD COLUMN expires_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_unblock_temp ON unblock_requests (email, expires_at);
`);
    },
  },
];
