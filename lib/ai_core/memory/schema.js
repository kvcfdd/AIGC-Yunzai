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
  payload    TEXT    NOT NULL DEFAULT '{}',
  response_tokens INTEGER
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
  context_tokens INTEGER,
  needs_rebuild INTEGER NOT NULL DEFAULT 0,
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

/** 旧库按需补列，已有消息没有模型用量时保留空值。 */
export function initSchema(db) {
  db.exec(SCHEMA)
  const context = db.prepare("PRAGMA table_info(aigc_context)").all()
  const history = db.prepare("PRAGMA table_info(aigc_message)").all()
  if (!context.some(column => column.name === "created_at")) db.exec("ALTER TABLE aigc_context ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0")
  if (!context.some(column => column.name === "context_tokens")) db.exec("ALTER TABLE aigc_context ADD COLUMN context_tokens INTEGER")
  if (!context.some(column => column.name === "needs_rebuild")) db.exec("ALTER TABLE aigc_context ADD COLUMN needs_rebuild INTEGER NOT NULL DEFAULT 0")
  if (!history.some(column => column.name === "response_tokens")) db.exec("ALTER TABLE aigc_message ADD COLUMN response_tokens INTEGER")
}

export function dropLegacyMessageFtsTriggers(db) {
  const names = ["aigc_message_fts_ai", "aigc_message_fts_ad", "aigc_message_fts_au"]
  const existing = names.filter(name => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name))
  if (!existing.length) return false
  db.exec(existing.map(name => `DROP TRIGGER IF EXISTS ${name}`).join(";\n"))
  return true
}
