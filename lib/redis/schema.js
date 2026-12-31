export const TABLES = { string: "redis_kv", hash: "redis_hash", zset: "redis_zset", set: "redis_set", list: "redis_list" }
export const TABLE_LIST = Object.values(TABLES)
export const KEY_UNION = TABLE_LIST.map(table => `SELECT key FROM ${table}${table === TABLES.hash ? " WHERE expires_at IS NULL OR expires_at>@now" : ""}`).join(" UNION ")

/** Redis 兼容层的表结构 */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS redis_kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS redis_hash (
  key   TEXT NOT NULL,
  field TEXT NOT NULL,
  value TEXT NOT NULL,
  expires_at INTEGER,
  PRIMARY KEY (key, field)
);

CREATE TABLE IF NOT EXISTS redis_zset (
  key    TEXT NOT NULL,
  member TEXT NOT NULL,
  score  REAL NOT NULL,
  PRIMARY KEY (key, member)
);

CREATE INDEX IF NOT EXISTS redis_zset_rank ON redis_zset (key, score, CAST(member AS BLOB));

CREATE TABLE IF NOT EXISTS redis_set (
  key    TEXT NOT NULL,
  member TEXT NOT NULL,
  PRIMARY KEY (key, member)
);

CREATE TABLE IF NOT EXISTS redis_list (
  key   TEXT NOT NULL,
  pos   INTEGER NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (key, pos)
);

CREATE TABLE IF NOT EXISTS redis_expires (
  key        TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS redis_expires_at ON redis_expires (expires_at);
`

export function assertDatabaseIndex(index) {
  if (!Number.isInteger(index) || index < 0 || index >= 16) throw new RangeError("ERR DB index is out of range")
}

/** 0 号库保留原表名，其他逻辑库仅替换内部固定的表名和索引名。 */
export function databaseSql(index, sql) {
  assertDatabaseIndex(index)
  return index ? sql.replaceAll("redis_", `redis_${index}_`) : sql
}

export function initSchema(db, index = 0) {
  const rank = databaseSql(index, "redis_zset_rank")
  const schema = databaseSql(index, SCHEMA)
  // 旧索引的末列为 member，按原始字节排序所需的表达式列在 SQLite 中没有列名。
  if (db.pragma(`index_info(${rank})`)[2]?.name === "member") {
    db.transaction(() => {
      db.exec(`DROP INDEX ${rank}`)
      db.exec(schema)
    })()
  } else db.exec(schema)
  const hash = databaseSql(index, "redis_hash")
  if (!db.pragma(`table_info(${hash})`).some(c => c.name === "expires_at")) db.exec(`ALTER TABLE ${hash} ADD COLUMN expires_at INTEGER`)
  db.exec(`CREATE INDEX IF NOT EXISTS ${hash}_key_exp ON ${hash}(key,expires_at) WHERE expires_at IS NOT NULL;
           CREATE INDEX IF NOT EXISTS ${hash}_exp ON ${hash}(expires_at) WHERE expires_at IS NOT NULL`)
}
