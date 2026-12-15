export const STATUS = { PENDING: "待確認", DONE: "已歸檔", UNSUMMARIZED: "未摘要", CANCELLED: "已取消", READ: "閱讀完畢", RELEASED: "已放生" };
export const canSupplement = (item) => item?.status === STATUS.PENDING || item?.status === STATUS.UNSUMMARIZED;
/** D1 狀態 → Notion「狀態」select 值（只有歸檔後的三種會寫進 Notion） */
export const NOTION_STATUS = { [STATUS.DONE]: "已歸檔", [STATUS.READ]: "閱讀完畢", [STATUS.RELEASED]: "放生" };
export const EVENT = { SAVED: "saved", ARCHIVED: "archived", PUSHED: "pushed", DONE: "done", RELEASED: "released", SNOOZED: "snoozed", REVIVED: "revived", SUMMARIZE: "summarize_call", PICKED: "picked", DEPTH_CHANGED: "depth_changed", EDITED: "edited" };
export const SOURCE = { DAILY: "daily", READ: "read", WEEKLY: "weekly", MANUAL: "manual", DEEP: "deep" };
/** 時長三級：短讀（<5 分鐘）、中讀（5–15）、長讀（>15）。舊值「快讀／深讀」與 NULL 視為尚未分類（由 /sort all 重判） */
export const DEPTH = { SHORT: "短讀", MID: "中讀", LONG: "長讀" };
export const DEPTHS = [DEPTH.SHORT, DEPTH.MID, DEPTH.LONG];
export const DEPTH_ICON = { [DEPTH.SHORT]: "⚡", [DEPTH.MID]: "⏱", [DEPTH.LONG]: "📖" };
export const isDepth = (v) => DEPTHS.includes(v);
/** 已分類的時長；舊值或 NULL 回 null */
export const depthOf = (item) => (isDepth(item?.depth) ? item.depth : null);
export const depthLabel = (d) => (isDepth(d) ? `${DEPTH_ICON[d]}${d}` : "");
/** 中讀、長讀併入深讀時段 */
export const isDeepForm = (d) => d === DEPTH.MID || d === DEPTH.LONG;
export const MAX_IN_PROGRESS = 2;
/** 內容類型為「資源清單」（例如免費課程目錄）的項目才有「📚 挑課」 */
export const RESOURCE_LIST = "資源清單";
export const isResourceList = (item) => item?.content_type === RESOURCE_LIST;
/** 目前時長判斷準則的版本；改準則時加 1，/sort all 會重判版本較低的項目 */
export const DEPTH_RUBRIC = 3;
/** 「已分類」的最低準則版本：depth 空或準則版本低於此值者視為尚未分類，不進每日推播與 /read */
export const CLASSIFIED_RUBRIC = 3;
const DEPTH_SQL = Object.fromEntries(DEPTHS.map((d) => [d, `depth='${d}' AND COALESCE(depth_rubric,0)>=${CLASSIFIED_RUBRIC}`]));
const UNCLASSIFIED_SQL = `(depth IS NULL OR depth NOT IN ('短讀','中讀','長讀') OR COALESCE(depth_rubric,0)<${CLASSIFIED_RUBRIC})`;
const J = (v) => JSON.stringify(v ?? []);
// Notion 歸檔的各次請求有逾時限制；Worker 若中途終止，下一輪仍能取得歸檔權。
const ARCHIVE_LEASE_MINUTES = 5;
const ARCHIVE_AVAILABLE = `(archive_started_at IS NULL OR archive_started_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now','-${ARCHIVE_LEASE_MINUTES} minutes'))`;
export const isArchiving = (item) => Date.parse(item.archive_started_at) > Date.now() - ARCHIVE_LEASE_MINUTES * 60_000;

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

/** 摘要結果寫入並進入「待確認」；歸檔或取消已開始時，不讓晚到的摘要覆蓋狀態 */
export async function setResult(db, id, r, rawText = null) {
  const result = await db
    .prepare(`UPDATE items SET title=?, one_liner=?, summary=?, key_points=?, list_items=?, cautions=?, is_truncated=?, candidate_tags=?, status=?, awaiting_screenshot=?, selected_tag=?, importance=?, importance_reason=?, importance_prev=NULL, content_type=?, hands_on_minutes=?, est_minutes=?, depth=?, depth_rubric=?, raw_text=COALESCE(?, raw_text) WHERE id=? AND status IN (?,?) AND ${ARCHIVE_AVAILABLE}`)
    .bind(r.title, r.one_liner, r.one_liner, J(r.key_points), J(r.list_items), J(r.cautions), r.is_truncated ? 1 : 0, JSON.stringify(r.tags), STATUS.PENDING, r.needsScreenshot ? 1 : 0, r.tags?.[0] ?? null, r.importance ?? null, r.importance_reason ?? null, r.content_type ?? null, r.hands_on_minutes ?? 0, r.est_minutes ?? null, isDepth(r.depth) ? r.depth : null, DEPTH_RUBRIC, rawText, id, STATUS.UNSUMMARIZED, STATUS.PENDING)
    .run();
  return !!result.meta?.changes;
}

export const CLEAR_NOTION_LINK = { notion_page_id: null, notion_url: null };

export async function update(db, id, fields, expected = {}) {
  const keys = Object.keys(fields);
  const match = Object.keys(expected).map((k) => ` AND ${k} IS ?`).join("");
  return db.prepare(`UPDATE items SET ${keys.map((k) => k + "=?").join(",")} WHERE id=?${match}`).bind(...Object.values(fields), id, ...Object.values(expected)).run();
}

/** 只修改仍有效的待確認卡，避免歸檔期間改動預選值或重新綁定卡片 */
export async function updatePendingCard(db, id, msgId, fields) {
  const keys = Object.keys(fields);
  const result = await db.prepare(`UPDATE items SET ${keys.map((k) => k + "=?").join(",")} WHERE id=? AND status=? AND ${ARCHIVE_AVAILABLE} AND bot_message_id IS ?`)
    .bind(...keys.map((k) => fields[k]), id, STATUS.PENDING, msgId).run();
  return !!result.meta?.changes;
}

export const listPending = async (db, limit = 10) =>
  (await db.prepare("SELECT * FROM items WHERE status=? ORDER BY created_at DESC, id DESC LIMIT ?").bind(STATUS.PENDING, limit).all()).results;

/** 待補內容：未摘要，或待確認且需要截圖／原文被截斷，新→舊 */
export const listSupplementable = async (db, chat_id, limit = 5) =>
  (await db.prepare("SELECT * FROM items WHERE chat_id=? AND (status=? OR (status=? AND (awaiting_screenshot=1 OR is_truncated=1))) ORDER BY created_at DESC, id DESC LIMIT ?").bind(chat_id, STATUS.UNSUMMARIZED, STATUS.PENDING, limit).all()).results;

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

const READY_TO_ARCHIVE = `status=? AND ${ARCHIVE_AVAILABLE} AND selected_tag<>'' AND importance<>''`;

/** 自動歸檔對象：已預選標籤與重要度的待確認項目，從最早的處理 */
export const listExpiredPending = async (db, cutoff) =>
  (await db.prepare(`SELECT id FROM items WHERE ${READY_TO_ARCHIVE} AND created_at<? ORDER BY created_at, id`).bind(STATUS.PENDING, cutoff).all()).results;

/** 手動與排程共用互斥，歸檔失敗時仍有原卡可重試 */
export async function claimArchive(db, id, msgId, cutoff) {
  const scheduled = cutoff !== undefined;
  const startedAt = new Date().toISOString();
  const r = await db.prepare(`UPDATE items SET archive_started_at=? WHERE id=? AND ${READY_TO_ARCHIVE} AND ${scheduled ? "created_at<?" : "bot_message_id IS ?"}`)
    .bind(startedAt, id, STATUS.PENDING, scheduled ? cutoff : msgId).run();
  return r.meta?.changes ? startedAt : null;
}

/** 只有取得本次歸檔權的請求能回寫結果 */
export async function finishArchive(db, id, startedAt, page = null) {
  const result = page
    ? await db.prepare("UPDATE items SET status=?, notion_page_id=?, notion_url=?, bot_message_id=NULL, archive_started_at=NULL WHERE id=? AND status=? AND archive_started_at=?")
      .bind(STATUS.DONE, page.id, page.url, id, STATUS.PENDING, startedAt).run()
    : await db.prepare("UPDATE items SET archive_started_at=NULL WHERE id=? AND archive_started_at=?").bind(id, startedAt).run();
  return !!result.meta?.changes;
}

export async function cancelOpenItem(db, id) {
  const result = await db.prepare(`UPDATE items SET status=?, awaiting_screenshot=0, archive_started_at=NULL WHERE id=? AND status IN (?,?) AND ${ARCHIVE_AVAILABLE}`)
    .bind(STATUS.CANCELLED, id, STATUS.PENDING, STATUS.UNSUMMARIZED).run();
  return !!result.meta?.changes;
}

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

/** 每日要推的短讀：從未推過優先，再依推播時間、重要度、收藏時間排序；只推已分類項目 */
export const nextToReadList = async (db, limit = 3) =>
  (await db.prepare(`SELECT * FROM items WHERE status=? AND ${DEPTH_SQL[DEPTH.SHORT]} ORDER BY last_pushed_at, ${IMP_RANK}, created_at, id LIMIT ?`).bind(STATUS.DONE, limit).all()).results;
export const nextToRead = async (db) => (await nextToReadList(db, 1))[0] ?? null;

/** 新推播前，讓所有舊推播卡失效 */
export const clearPushCards = (db) => db.prepare("UPDATE items SET push_message_id=NULL WHERE push_message_id IS NOT NULL").run();

/** 已放生清單（最近放生在前；以事件時間排序，沒有事件者排後） */
export const listReleased = async (db, limit = 5, offset = 0) =>
  (await db.prepare("SELECT i.*, (SELECT MAX(created_at) FROM events e WHERE e.item_id=i.id AND e.type='released') AS released_at FROM items i WHERE i.status=? ORDER BY released_at IS NULL, released_at DESC, i.id DESC LIMIT ? OFFSET ?").bind(STATUS.RELEASED, limit, offset).all()).results;

export const listUnreadByImportance = async (db, level, limit = 5, depth = DEPTH.SHORT, offset = 0) =>
  (await db.prepare(`SELECT * FROM items WHERE status=? AND importance=? AND ${DEPTH_SQL[depth]} ORDER BY (in_progress_at IS NOT NULL) DESC, created_at, id LIMIT ? OFFSET ?`).bind(STATUS.DONE, level, limit, offset).all()).results;

/** { 高: n, 中: n, 低: n }（只算三級；指定時長） */
export async function countUnreadByImportance(db, depth = DEPTH.SHORT) {
  const rows = (await db.prepare(`SELECT importance, COUNT(*) AS n FROM items WHERE status=? AND ${DEPTH_SQL[depth]} GROUP BY importance`).bind(STATUS.DONE).all()).results;
  const out = { 高: 0, 中: 0, 低: 0 };
  for (const r of rows) if (r.importance in out) out[r.importance] = r.n;
  return out;
}

export const countUnreadByDepth = async (db, depth) =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM items WHERE status=? AND ${DEPTH_SQL[depth]}`).bind(STATUS.DONE).first()).n;
/** 已歸檔但尚未分類（舊的快讀／深讀或空值）的則數；/sort all 重判前不會出現在推播與 /read */
export const countUnclassified = async (db) =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM items WHERE status=? AND ${UNCLASSIFIED_SQL}`).bind(STATUS.DONE).first()).n;

// ---- 深讀 ----
/** 進行中的深讀（最多 2 則），挑選時間早→晚 */
export const listInProgress = async (db, limit = MAX_IN_PROGRESS) =>
  (await db.prepare("SELECT * FROM items WHERE status=? AND in_progress_at IS NOT NULL ORDER BY in_progress_at, id LIMIT ?").bind(STATUS.DONE, limit).all()).results;
export const countInProgress = async (db) =>
  (await db.prepare("SELECT COUNT(*) AS n FROM items WHERE status=? AND in_progress_at IS NOT NULL").bind(STATUS.DONE).first()).n;
/** 深讀時段候選（不含進行中）：先看多久沒出現，再依重要度與收藏時間排序 */
export const listDeepCandidates = async (db, depth, limit = 5) =>
  (await db.prepare(`SELECT * FROM items WHERE status=? AND ${DEPTH_SQL[depth]} AND in_progress_at IS NULL ORDER BY last_deep_shown_at, ${IMP_RANK}, created_at, id LIMIT ?`).bind(STATUS.DONE, limit).all()).results;

export async function markDeepCandidatesShown(db, ids, shownAt) {
  if (!ids.length) return;
  await db.prepare(`UPDATE items SET last_deep_shown_at=? WHERE id IN (${ids.map(() => "?").join(",")})`).bind(shownAt, ...ids).run();
}
const MANUAL_EDITED = "EXISTS (SELECT 1 FROM events e WHERE e.item_id=items.id AND e.type IN ('depth_changed','edited'))";
/**
 * /sort 的處理對象（已歸檔，舊→新）：
 * - 一般：depth 為空
 * - all：尚未分類（depth 空、舊值快讀／深讀，或準則版本低於目前版本）
 * 每列多一個 manual 欄位：events 有 depth_changed／edited（owner 在編輯面板手改過）者為 1，
 * 重判時這類項目的重要度與理由不動，但仍補上新的三級時長（否則會落在「尚未分類」而從推播與 /read 消失）。
 */
export async function listForSort(db, all = false) {
  const where = all ? `status=? AND (depth IS NULL OR depth NOT IN ('短讀','中讀','長讀') OR COALESCE(depth_rubric,0)<${DEPTH_RUBRIC})` : "status=? AND depth IS NULL";
  return (await db.prepare(`SELECT *, ${MANUAL_EDITED} AS manual FROM items WHERE ${where} ORDER BY id`).bind(STATUS.DONE).all()).results;
}

// ---- 週彙整用：依時長統計 ----
/** { 短讀: { type: n }, 中讀: {…}, 長讀: {…} }（created_at >= sinceIso；尚未分類的項目不列入） */
export async function countEventsByDepthSince(db, sinceIso) {
  const rows = (await db.prepare("SELECT i.depth AS d, e.type AS type, COUNT(*) AS n FROM events e JOIN items i ON i.id=e.item_id WHERE e.created_at>=? GROUP BY d, e.type").bind(sinceIso).all()).results;
  const out = Object.fromEntries(DEPTHS.map((d) => [d, {}]));
  for (const r of rows) if (out[r.d]) out[r.d][r.type] = r.n;
  return out;
}

/**
 * 深讀時段：近 7 天 source=deep 的 picked 事件，依台灣日期分組（每個排程時段各占一天）。
 * 時段「有下文」＝該時段挑中的每個項目，之後都有 done 或 released 事件。
 */
export async function deepSessionStats(db, sinceIso, dayOf) {
  const picks = (await db.prepare("SELECT item_id, created_at FROM events WHERE type=? AND source=? AND created_at>=? AND item_id IS NOT NULL ORDER BY created_at").bind(EVENT.PICKED, SOURCE.DEEP, sinceIso).all()).results;
  if (!picks.length) return { sessions: 0, followed: 0 };
  const ids = [...new Set(picks.map((p) => p.item_id))];
  const fu = (await db.prepare(`SELECT item_id, created_at FROM events WHERE type IN (?,?) AND item_id IN (${ids.map(() => "?").join(",")})`).bind(EVENT.DONE, EVENT.RELEASED, ...ids).all()).results;
  const days = new Map();
  for (const p of picks) {
    const k = dayOf(new Date(p.created_at));
    if (!days.has(k)) days.set(k, []);
    days.get(k).push(p);
  }
  let followed = 0;
  for (const list of days.values()) if (list.every((p) => fu.some((f) => f.item_id === p.item_id && f.created_at >= p.created_at))) followed++;
  return { sessions: days.size, followed };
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
    const result = await update(db, r.id, { status: ns, read_at: ns === STATUS.READ ? now : null, ...(ns === STATUS.DONE ? {} : { in_progress_at: null }) }, { status: r.status, notion_page_id: r.notion_page_id });
    if (!result.meta.changes) continue;
    if (r.status === STATUS.CANCELLED) { out.restored++; continue; }
    const type = ns === STATUS.READ ? EVENT.DONE : ns === STATUS.RELEASED ? EVENT.RELEASED : EVENT.REVIVED;
    out[ns === STATUS.READ ? "read" : ns === STATUS.RELEASED ? "released" : "unread"]++;
    await logEvent(db, { user_id: userId, item_id: r.id, type, source: SOURCE.MANUAL });
  }
  return out;
}

// ---- 學習收藏庫（/learn）：一門一筆，只存在 D1 ----
export const LEARN = { TODO: "待學", DOING: "學習中", DONE: "學完" };
/** 課程摘要字數上限 */
export const LEARN_SUMMARY_MAX = 30;
/** 學習中的課出現在深讀時段的上限（不計入「進行中上限 2」） */
export const LEARN_DEEP_MAX = 5;

/** 這篇來源已存過的課名（同名略過用） */
export async function learnNamesOf(db, source_item_id) {
  return new Set((await db.prepare("SELECT name FROM learn_items WHERE source_item_id=?").bind(source_item_id).all()).results.map((r) => r.name));
}

/** 存入勾選的課；同一篇來源裡同名的略過（含手動新增的）。回傳 { added, skipped } */
export async function addLearnItems(db, chat_id, source_item_id, courses) {
  let added = 0;
  const now = new Date().toISOString();
  const have = await learnNamesOf(db, source_item_id);
  for (const c of courses) {
    if (have.has(c.name)) continue;
    const r = await db.prepare("INSERT OR IGNORE INTO learn_items (chat_id,source_item_id,name,summary,status,created_at) VALUES (?,?,?,?,?,?)")
      .bind(chat_id, source_item_id, c.name, c.summary ?? null, LEARN.TODO, now).run();
    if (r.meta?.changes) added++;
  }
  return { added, skipped: courses.length - added };
}

/** 一門課＋來源文章的標題與連結（標題為空時用原文第一行等後備，由呼叫端的 itemTitle 處理） */
export const getLearn = (db, id) =>
  db.prepare("SELECT l.*, i.title AS src_title, i.raw_text AS src_raw, i.one_liner AS src_one, i.url AS src_url, i.original_url AS src_original FROM learn_items l LEFT JOIN items i ON i.id=l.source_item_id WHERE l.id=?").bind(id).first();

const LEARN_OPEN = `status IN ('${LEARN.TODO}','${LEARN.DOING}')`;
/** /learn 清單：待學＋學習中，學習中在前，其餘依存入時間 */
export const listLearn = async (db, limit = 5, offset = 0) =>
  (await db.prepare(`SELECT * FROM learn_items WHERE ${LEARN_OPEN} ORDER BY status='${LEARN.DOING}' DESC, created_at, id LIMIT ? OFFSET ?`).bind(limit, offset).all()).results;
export const countLearn = async (db) =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM learn_items WHERE ${LEARN_OPEN}`).first()).n;
/** 深讀時段的「📚 學習中」：按「開始學」的課，開始早→晚 */
export const listLearning = async (db, limit = LEARN_DEEP_MAX) =>
  (await db.prepare("SELECT * FROM learn_items WHERE status=? ORDER BY started_at, id LIMIT ?").bind(LEARN.DOING, limit).all()).results;

/** 改狀態：開始學記 started_at、學完記 done_at */
export async function setLearnStatus(db, id, status) {
  const now = new Date().toISOString();
  if (status === LEARN.DOING) await db.prepare("UPDATE learn_items SET status=?, started_at=COALESCE(started_at,?) WHERE id=?").bind(status, now, id).run();
  else if (status === LEARN.DONE) await db.prepare("UPDATE learn_items SET status=?, done_at=? WHERE id=?").bind(status, now, id).run();
  else await db.prepare("UPDATE learn_items SET status=? WHERE id=?").bind(status, id).run();
}
export const deleteLearn = (db, id) => db.prepare("DELETE FROM learn_items WHERE id=?").bind(id).run();

// ---- 學習收藏庫：手動新增與編輯 ----
/** 手動輸入的課名長度上限（超過就請使用者縮短，不默默截斷） */
export const LEARN_NAME_MAX = 60;
/** 課程連結長度上限 */
export const LEARN_URL_MAX = 500;
/** 手動新增／編輯進行中的暫存（放在 pending_inputs，message_id 欄位存「正在等回覆的提示訊息」的 id，0＝沒在等） */
export const LEARN_DRAFT = "learn_draft";

/** 手動新增一門課（source_item_id 可為 null＝沒有來源文章）。回傳新課的 id */
export async function addLearnManual(db, chat_id, { source_item_id = null, name, summary = null, url = null }) {
  const r = await db.prepare("INSERT INTO learn_items (chat_id,source_item_id,name,summary,url,manual,status,created_at) VALUES (?,?,?,?,?,1,?,?)")
    .bind(chat_id, source_item_id, name, summary || null, url || null, LEARN.TODO, new Date().toISOString()).run();
  return r.meta?.last_row_id;
}

/** 整個收藏庫（含學完）裡同名的課（不分大小寫）；沒有回 null */
export const findLearnByName = (db, name) =>
  db.prepare("SELECT id, name, status FROM learn_items WHERE name=? COLLATE NOCASE ORDER BY id LIMIT 1").bind(name).first();

/** 編輯存檔：只更新傳入的欄位，清空的摘要與連結存成 NULL，並標成手動編輯 */
export function updateLearn(db, id, fields) {
  const keys = ["name", "summary", "url"].filter((key) => Object.hasOwn(fields, key));
  const assignments = keys.map((key) => `${key}=?`).join(", ");
  return db.prepare(`UPDATE learn_items SET ${assignments}, manual=1 WHERE id=? AND ${LEARN_OPEN}`)
    .bind(...keys.map((key) => fields[key] || null), id).run();
}

const draftOf = (row) => {
  if (!row || row.kind !== LEARN_DRAFT) return null;
  try { return { ...JSON.parse(row.content), id: row.id, prompt: row.message_id }; } catch { return null; }
};
export async function createLearnDraft(db, chat_id, data) {
  const id = await addPendingInput(db, { chat_id, message_id: 0, kind: LEARN_DRAFT, content: JSON.stringify(data) });
  return { ...data, id, prompt: 0 };
}
export const getLearnDraft = async (db, id) => draftOf(await getPendingInput(db, id));
/** 以「正在等回覆的提示訊息」id 找暫存（使用者回覆那則提示時用） */
export const findLearnDraftByPrompt = async (db, chat_id, mid) =>
  draftOf(await db.prepare("SELECT * FROM pending_inputs WHERE chat_id=? AND kind=? AND message_id=?").bind(chat_id, LEARN_DRAFT, mid).first());
export async function saveLearnDraft(db, draft) {
  const { id, prompt, ...data } = draft;
  await db.prepare("UPDATE pending_inputs SET content=?, message_id=? WHERE id=? AND kind=?").bind(JSON.stringify(data), prompt || 0, id, LEARN_DRAFT).run();
}
/** 取走暫存（存檔、取消、還是存用）：只有第一次能取到，連點兩下不會寫兩筆 */
export async function takeLearnDraft(db, id) {
  const draft = await getLearnDraft(db, id);
  if (!draft) return null;
  const r = await db.prepare("DELETE FROM pending_inputs WHERE id=? AND kind=?").bind(id, LEARN_DRAFT).run();
  return r.meta?.changes ? draft : null;
}
