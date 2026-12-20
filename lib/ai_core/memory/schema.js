/** 对话上下文表结构
 */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS aigc_message (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  self_id    TEXT    NOT NULL,
  user_id    TEXT    NOT NULL,
  turn       INTEGER NOT NULL,
  role       TEXT    NOT NULL CHECK (role IN ('user','assistant','tool','system')),
  content    TEXT,
  created_at INTEGER NOT NULL,
  payload    TEXT    NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS aigc_message_user_turn ON aigc_message (self_id, user_id, turn);

CREATE TABLE IF NOT EXISTS aigc_context (
  self_id TEXT    NOT NULL,
  user_id TEXT    NOT NULL,
  turn    INTEGER NOT NULL,
  seq     INTEGER NOT NULL,
  role    TEXT    NOT NULL,
  content     TEXT,
  payload     TEXT    NOT NULL DEFAULT '{}',
  created_at  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (self_id, user_id, turn, seq)
);

CREATE INDEX IF NOT EXISTS aigc_context_user_turn ON aigc_context (self_id, user_id, turn);

CREATE TABLE IF NOT EXISTS aigc_group_context (
  id          INTEGER PRIMARY KEY,
  self_id     TEXT    NOT NULL,
  group_id    TEXT    NOT NULL,
  user_id     TEXT,
  messages    TEXT    NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS aigc_group_context_turn ON aigc_group_context (self_id, group_id, id);
CREATE INDEX IF NOT EXISTS aigc_group_context_time ON aigc_group_context (created_at);
`

export function migrateContextCreatedAt(db) {
  const columns = db.prepare("PRAGMA table_info(aigc_context)").all()
  if (columns.some(column => column.name === "created_at")) return
  db.exec("ALTER TABLE aigc_context ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0")
}

/** 建表 */
export function initSchema(db) {
  db.exec(SCHEMA)
}

export function dropLegacyMessageFtsTriggers(db) {
  const names = ["aigc_message_fts_ai", "aigc_message_fts_ad", "aigc_message_fts_au"]
  const existing = names.filter(name => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name))
  if (!existing.length) return false
  db.exec(existing.map(name => `DROP TRIGGER IF EXISTS ${name}`).join(";\n"))
  return true
}
