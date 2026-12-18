import { deleteMemoryRows } from "./retention.js"

export const RELATIONS = ["continues", "updates", "resolves", "contradicts", "related"]

/** 附加表与旧版故事表分开升级，保留所有已有故事 ID 和向量。 */
export function ensureEvents(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS aigc_memory_batch(
 self_id TEXT NOT NULL,user_id TEXT NOT NULL,day TEXT NOT NULL,digest TEXT NOT NULL,output TEXT NOT NULL,created_at INTEGER NOT NULL,
 PRIMARY KEY(self_id,user_id,day,digest));
 CREATE INDEX IF NOT EXISTS aigc_memory_batch_time ON aigc_memory_batch(created_at);
 CREATE TABLE IF NOT EXISTS aigc_memory_event(
 story_id INTEGER PRIMARY KEY, self_id TEXT NOT NULL, user_id TEXT NOT NULL,
 topic TEXT NOT NULL, sources TEXT NOT NULL
 );
 CREATE INDEX IF NOT EXISTS aigc_event_topic ON aigc_memory_event(self_id,user_id,topic,story_id);
 CREATE TABLE IF NOT EXISTS aigc_memory_link(
 newer INTEGER NOT NULL, older INTEGER NOT NULL, relation TEXT NOT NULL,
 PRIMARY KEY(newer,older));
 CREATE INDEX IF NOT EXISTS aigc_link_reverse ON aigc_memory_link(older);
 CREATE TRIGGER IF NOT EXISTS aigc_story_remove_event AFTER DELETE ON aigc_memory_story BEGIN
 DELETE FROM aigc_memory_event WHERE story_id=old.id;
 DELETE FROM aigc_memory_link WHERE older=old.id OR newer=old.id;
 END;`)
}

export function indexEvent(db, sid, id, story) {
  if (story.isEmpty) return
  const topic = String(story.topic || "")
    .trim()
    .slice(0, 64)
  db.prepare("INSERT INTO aigc_memory_event(story_id,self_id,user_id,topic,sources) VALUES(?,?,?,?,?)").run(id, sid.self_id, sid.user_id, topic, JSON.stringify(story.sources || []))
  if (topic.length >= 2 && !/^(?:日常|闲聊|日常聊天|其他|无|未分类)$/.test(topic)) {
    const prev = db.prepare("SELECT story_id FROM aigc_memory_event WHERE self_id=? AND user_id=? AND topic=? AND story_id<? ORDER BY story_id DESC LIMIT 1").get(sid.self_id, sid.user_id, topic, id)
    if (prev) linkEvents(db, sid, id, prev.story_id, "continues")
  }
}

export function linkEvents(db, sid, newer, older, relation) {
  if (!RELATIONS.includes(relation) || newer === older) return false
  return !!db
    .prepare(
      `INSERT OR REPLACE INTO aigc_memory_link(newer,older,relation)
 SELECT a.id,b.id,? FROM aigc_memory_story a JOIN aigc_memory_story b ON b.user_id=a.user_id AND b.self_id=a.self_id
 WHERE a.self_id=? AND a.user_id=? AND a.id=? AND b.id=? AND a.is_empty=0 AND b.is_empty=0
 AND (a.day>b.day OR (a.day=b.day AND a.story_index>b.story_index))`,
    )
    .run(relation, sid.self_id, sid.user_id, newer, older).changes
}

export function clearBatches(db, sid) {
  return deleteMemoryRows(db, "aigc_memory_batch", { sid })
}

export function pruneBatches(db, now = Date.now()) {
  return deleteMemoryRows(db, "aigc_memory_batch", { cutoff: now - 7 * 86400000 })
}

export function eventLinks(db, sid, id) {
  return db
    .prepare(
      `SELECT s.id,s.day,s.story_index,s.start_at,s.end_at,s.summary,s.importance,s.chats,s.is_empty,s.notes_done,s.notes_attempts,s.created_at,s.updated_at,l.relation,l.newer=s.id AS subsequent
 FROM aigc_memory_link l JOIN aigc_memory_story s ON s.id=CASE WHEN l.newer=? THEN l.older ELSE l.newer END
 WHERE (l.newer=? OR l.older=?) AND s.self_id=? AND s.user_id=? AND s.is_empty=0 ORDER BY s.day DESC,s.story_index DESC LIMIT 8`,
    )
    .all(id, id, id, sid.self_id, sid.user_id)
}

export function eventDetail(db, row) {
  const meta = db.prepare("SELECT topic,sources FROM aigc_memory_event WHERE story_id=?").get(row.id)
  return { topic: meta?.topic || "", sources: JSON.parse(meta?.sources || "[]"), links: eventLinks(db, row, row.id) }
}
