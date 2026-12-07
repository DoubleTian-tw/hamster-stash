export const STATUS = { PENDING: "待確認", DONE: "已歸檔", UNSUMMARIZED: "未摘要", CANCELLED: "已取消", READ: "閱讀完畢", RELEASED: "已放生" };
/** D1 狀態 → Notion「狀態」select 值（只有歸檔後的三種會寫進 Notion） */
export const NOTION_STATUS = { [STATUS.DONE]: "已歸檔", [STATUS.READ]: "閱讀完畢", [STATUS.RELEASED]: "放生" };
export const EVENT = { SAVED: "saved", ARCHIVED: "archived", PUSHED: "pushed", DONE: "done", RELEASED: "released", SNOOZED: "snoozed", REVIVED: "revived", SUMMARIZE: "summarize_call" };
export const SOURCE = { DAILY: "daily", READ: "read", WEEKLY: "weekly", MANUAL: "manual" };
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
  (await db.prepare("SELECT * FROM items WHERE status IN (?,?,?) AND created_at>=? ORDER BY created_at").bind(STATUS.DONE, STATUS.READ, STATUS.RELEASED, sinceIso).all()).results;

// ---- 事件紀錄 ----
/** 寫一筆事件；統計用途，失敗只記 log 不影響主流程 */
export async function logEvent(db, { user_id, item_id = null, type, source }) {
  try {
    await db.prepare("INSERT INTO events (user_id,item_id,type,source,created_at) VALUES (?,?,?,?,?)")
      .bind(Number(user_id) || 0, item_id ?? null, type, source, new Date().toISOString()).run();
  } catch (e) {
    console.error(JSON.stringify({ ev: "event_log_error", type, msg: String(e?.message || "").slice(0, 80) }));
  }
}

/** { type: 次數 }（created_at >= sinceIso） */
export async function countEventsSince(db, sinceIso) {
  const rows = (await db.prepare("SELECT type, COUNT(*) AS n FROM events WHERE created_at>=? GROUP BY type").bind(sinceIso).all()).results;
  return Object.fromEntries(rows.map((r) => [r.type, r.n]));
}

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

// ---- 閱讀（待閱讀＝已歸檔） ----
const IMP_RANK = "CASE importance WHEN '高' THEN 0 WHEN '中' THEN 1 WHEN '低' THEN 2 ELSE 3 END";

/** 要推的待閱讀：重要度 高→中→低，同級最久沒推過（沒推過最優先），再依收藏時間最早 */
export const nextToReadList = async (db, limit = 3) =>
  (await db.prepare(`SELECT * FROM items WHERE status=? ORDER BY ${IMP_RANK}, COALESCE(last_pushed_at,''), created_at, id LIMIT ?`).bind(STATUS.DONE, limit).all()).results;
export const nextToRead = async (db) => (await nextToReadList(db, 1))[0] ?? null;

/** 新推播前，讓所有舊推播卡失效 */
export const clearPushCards = (db) => db.prepare("UPDATE items SET push_message_id=NULL WHERE push_message_id IS NOT NULL").run();

/** 已放生清單（最近放生在前；以事件時間排序，沒有事件者排後） */
export const listReleased = async (db, limit = 5) =>
  (await db.prepare("SELECT i.*, (SELECT MAX(created_at) FROM events e WHERE e.item_id=i.id AND e.type='released') AS released_at FROM items i WHERE i.status=? ORDER BY released_at IS NULL, released_at DESC, i.id DESC LIMIT ?").bind(STATUS.RELEASED, limit).all()).results;

export const listUnreadByImportance = async (db, level, limit = 5) =>
  (await db.prepare("SELECT * FROM items WHERE status=? AND importance=? ORDER BY created_at, id LIMIT ?").bind(STATUS.DONE, level, limit).all()).results;

/** { 高: n, 中: n, 低: n }（只算三級） */
export async function countUnreadByImportance(db) {
  const rows = (await db.prepare("SELECT importance, COUNT(*) AS n FROM items WHERE status=? GROUP BY importance").bind(STATUS.DONE).all()).results;
  const out = { 高: 0, 中: 0, 低: 0 };
  for (const r of rows) if (r.importance in out) out[r.importance] = r.n;
  return out;
}

const normId = (v) => String(v ?? "").replace(/-/g, "").toLowerCase();

/**
 * Notion → D1 狀態同步（只動狀態，且只依 Notion 明確回傳的頁面）。
 * notionStates：Map(頁面 id → D1 狀態名稱；讀不到狀態者為 undefined/非字串)。id 比對一律去連字號＋小寫。
 * - 只處理 Notion 明確回傳、狀態為 已歸檔／閱讀完畢／已放生 且與 D1 不同的項目
 *   （D1 已取消但有 page id 者，Notion 明確回傳時視為先前誤判而還原；使用者 /remove 的項目沒有 page id，不會被對上）
 * - D1 有、Notion 查不到：不改，只回報筆數
 * - 護欄：沒有任何可用狀態，或 D1 現有（已歸檔／閱讀完畢／已放生）項目對得上的不到一半 → 整批放棄
 * - 一般狀態變更寫事件（source=manual，代表在 Notion 手動改）；已取消還原屬於修正誤判，不寫事件
 */
export async function applyNotionStates(db, notionStates, { now = new Date().toISOString(), userId = 0 } = {}) {
  const SYNCABLE = [STATUS.DONE, STATUS.READ, STATUS.RELEASED];
  const valid = new Map();
  for (const [id, name] of notionStates) if (SYNCABLE.includes(name)) valid.set(normId(id), name);
  const rows = (await db.prepare("SELECT id, status, notion_page_id FROM items WHERE status IN (?,?,?,?) AND notion_page_id IS NOT NULL").bind(...SYNCABLE, STATUS.CANCELLED).all()).results;
  const active = rows.filter((r) => r.status !== STATUS.CANCELLED);
  const matchedActive = active.filter((r) => valid.has(normId(r.notion_page_id))).length;
  const out = { read: 0, unread: 0, released: 0, restored: 0, notFound: active.length - matchedActive, active: active.length, matched: matchedActive, notionValid: valid.size, aborted: null };
  if (!valid.size) return { ...out, aborted: "empty" };
  if (active.length && matchedActive * 2 < active.length) return { ...out, aborted: "low_match" };
  for (const r of rows) {
    const ns = valid.get(normId(r.notion_page_id));
    if (!ns || ns === r.status) continue;
    await update(db, r.id, { status: ns, read_at: ns === STATUS.READ ? now : null });
    if (r.status === STATUS.CANCELLED) { out.restored++; continue; }
    const type = ns === STATUS.READ ? EVENT.DONE : ns === STATUS.RELEASED ? EVENT.RELEASED : EVENT.REVIVED;
    out[ns === STATUS.READ ? "read" : ns === STATUS.RELEASED ? "released" : "unread"]++;
    await logEvent(db, { user_id: userId, item_id: r.id, type, source: SOURCE.MANUAL });
  }
  return out;
}
