export const STATUS = { PENDING: "待確認", DONE: "已歸檔", UNSUMMARIZED: "未摘要", CANCELLED: "已取消" };
const J = (v) => JSON.stringify(v ?? []);

export async function createItem(db, { chat_id, message_id, idx = 0, url, original_url, url_norm, platform, raw_text }) {
  const r = await db
    .prepare("INSERT OR IGNORE INTO items (chat_id,message_id,src_key,url,original_url,url_norm,platform,raw_text,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .bind(chat_id, message_id, `${chat_id}:${message_id}:${idx}`, url ?? null, original_url ?? url ?? null, url_norm ?? null, platform ?? "其他", raw_text ?? null, STATUS.UNSUMMARIZED, new Date().toISOString())
    .run();
  if (!r.meta?.changes) return null; // 重複的 Telegram 更新
  return db.prepare("SELECT * FROM items WHERE src_key=?").bind(`${chat_id}:${message_id}:${idx}`).first();
}

export const getItem = (db, id) => db.prepare("SELECT * FROM items WHERE id=?").bind(id).first();
export const findByNorm = (db, norm) => db.prepare("SELECT * FROM items WHERE url_norm=? ORDER BY id DESC LIMIT 1").bind(norm).first();
export const findByBotMessage = (db, chat_id, mid) => db.prepare("SELECT * FROM items WHERE chat_id=? AND bot_message_id=?").bind(chat_id, mid).first();

export async function setResult(db, id, r) {
  await db
    .prepare("UPDATE items SET title=?, one_liner=?, summary=?, key_points=?, list_items=?, cautions=?, is_truncated=?, candidate_tags=?, status=?, awaiting_screenshot=?, selected_tag=NULL, importance=NULL WHERE id=?")
    .bind(r.title, r.one_liner, r.one_liner, J(r.key_points), J(r.list_items), J(r.cautions), r.is_truncated ? 1 : 0, JSON.stringify(r.tags), STATUS.PENDING, r.needsScreenshot ? 1 : 0, id)
    .run();
}

export async function update(db, id, fields) {
  const keys = Object.keys(fields);
  await db.prepare(`UPDATE items SET ${keys.map((k) => k + "=?").join(",")} WHERE id=?`).bind(...keys.map((k) => fields[k]), id).run();
}

export const listPending = async (db, limit = 10) =>
  (await db.prepare("SELECT * FROM items WHERE status=? ORDER BY created_at DESC, id DESC LIMIT ?").bind(STATUS.PENDING, limit).all()).results;

/** 待補內容：待確認且（需要截圖或被截斷），新→舊 */
export const listSupplementable = async (db, chat_id, limit = 5) =>
  (await db.prepare("SELECT * FROM items WHERE chat_id=? AND status=? AND (awaiting_screenshot=1 OR is_truncated=1) ORDER BY created_at DESC, id DESC LIMIT ?").bind(chat_id, STATUS.PENDING, limit).all()).results;

export async function addPendingInput(db, { chat_id, message_id, kind, content, file_id }) {
  const r = await db.prepare("INSERT INTO pending_inputs (chat_id,message_id,kind,content,file_id,created_at) VALUES (?,?,?,?,?,?)")
    .bind(chat_id, message_id, kind, content ?? null, file_id ?? null, new Date().toISOString()).run();
  return r.meta?.last_row_id;
}
export const getPendingInput = (db, id) => db.prepare("SELECT * FROM pending_inputs WHERE id=?").bind(id).first();
export const deletePendingInput = (db, id) => db.prepare("DELETE FROM pending_inputs WHERE id=?").bind(id).run();
export const purgePendingInputs = (db, cutoffIso) => db.prepare("DELETE FROM pending_inputs WHERE created_at<?").bind(cutoffIso).run();

export const countByStatus = async (db, status) =>
  (await db.prepare("SELECT COUNT(*) AS n FROM items WHERE status=?").bind(status).first()).n;

export const archivedSince = async (db, sinceIso) =>
  (await db.prepare("SELECT * FROM items WHERE status=? AND created_at>=? ORDER BY created_at").bind(STATUS.DONE, sinceIso).all()).results;

/** 待確認＋未摘要（/remove 用），新→舊 */
export const listRemovable = async (db, limit = 10) =>
  (await db.prepare("SELECT * FROM items WHERE status IN (?,?) ORDER BY created_at DESC, id DESC LIMIT ?").bind(STATUS.PENDING, STATUS.UNSUMMARIZED, limit).all()).results;

/** 已取消的連結重新收藏：重置狀態 */
export const resetItem = (db, id, original_url) =>
  update(db, id, { status: STATUS.UNSUMMARIZED, selected_tag: null, importance: null, bot_message_id: null, awaiting_screenshot: 0, is_truncated: 0, notion_page_id: null, notion_url: null, original_url });

/** /pending 用：待確認＋未摘要，新→舊 */
export const listOpen = async (db, limit = 5) =>
  (await db.prepare("SELECT * FROM items WHERE status IN (?,?) ORDER BY created_at DESC, id DESC LIMIT ?").bind(STATUS.PENDING, STATUS.UNSUMMARIZED, limit).all()).results;
export const countOpen = async (db) =>
  (await db.prepare("SELECT COUNT(*) AS n FROM items WHERE status IN (?,?)").bind(STATUS.PENDING, STATUS.UNSUMMARIZED).first()).n;
