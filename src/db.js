export const STATUS = { PENDING: "待確認", DONE: "已歸檔", UNSUMMARIZED: "未摘要" };

export async function createItem(db, { chat_id, message_id, url, title, raw_text }) {
  const now = new Date().toISOString();
  const r = await db
    .prepare("INSERT OR IGNORE INTO items (chat_id,message_id,url,title,raw_text,status,created_at) VALUES (?,?,?,?,?,?,?)")
    .bind(chat_id, message_id, url ?? null, title ?? null, raw_text ?? null, STATUS.UNSUMMARIZED, now)
    .run();
  if (!r.meta?.changes) return null; // 重複的 Telegram 更新
  return db.prepare("SELECT * FROM items WHERE chat_id=? AND message_id=?").bind(chat_id, message_id).first();
}

export const getItem = (db, id) => db.prepare("SELECT * FROM items WHERE id=?").bind(id).first();

export async function setSummary(db, id, { summary, tags, needsScreenshot }) {
  await db
    .prepare("UPDATE items SET summary=?, candidate_tags=?, status=?, awaiting_screenshot=?, selected_tag=NULL, importance=NULL WHERE id=?")
    .bind(summary, JSON.stringify(tags), STATUS.PENDING, needsScreenshot ? 1 : 0, id)
    .run();
}

export async function update(db, id, fields) {
  const keys = Object.keys(fields);
  await db.prepare(`UPDATE items SET ${keys.map((k) => k + "=?").join(",")} WHERE id=?`).bind(...keys.map((k) => fields[k]), id).run();
}

export const findAwaitingScreenshot = (db, chat_id) =>
  db.prepare("SELECT * FROM items WHERE chat_id=? AND awaiting_screenshot=1 AND status=? ORDER BY id DESC LIMIT 1").bind(chat_id, STATUS.PENDING).first();

export const countByStatus = async (db, status) =>
  (await db.prepare("SELECT COUNT(*) AS n FROM items WHERE status=?").bind(status).first()).n;

export const archivedSince = async (db, sinceIso) =>
  (await db.prepare("SELECT * FROM items WHERE status=? AND created_at>=? ORDER BY created_at").bind(STATUS.DONE, sinceIso).all()).results;
