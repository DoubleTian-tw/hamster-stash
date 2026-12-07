import * as db from "./db.js";
import { formatReading, clip, TG_LIMIT } from "./telegram.js";
import { itemTitle } from "./notion.js";
import { TAGS } from "./gemini.js";

const LEVELS = ["高", "中", "低"];
export const DAILY_COUNT = 3;
export const DEEP_LIST = 5;
const { EVENT, SOURCE, STATUS, DEPTH } = db;
/** callback 內的消化方式代碼 */
const DCODE = { [DEPTH.QUICK]: "q", [DEPTH.DEEP]: "d" };
const DFROM = { q: DEPTH.QUICK, d: DEPTH.DEEP };

/** owner 的 Telegram ID（第一批事件的 user_id 固定寫 owner） */
export const ownerId = (env) => Number(String(env.ALLOWED_TELEGRAM_USER_ID ?? "").trim()) || 0;
export const logEvent = (env, item_id, type, source) => db.logEvent(env.DB, { user_id: ownerId(env), item_id, type, source });

export function notionUrlOf(item) {
  if (item.notion_url) return item.notion_url;
  if (item.notion_page_id) return `https://www.notion.so/${String(item.notion_page_id).replace(/-/g, "")}`;
  return null;
}

export const linkOf = (item) => item.original_url || item.url || null;

/** 「在 Notion 開啟」「原始貼文」連結列；沒有任何連結回 undefined */
export function doneButtons(item) {
  const row = [];
  const n = notionUrlOf(item);
  if (n) row.push({ text: "在 Notion 開啟", url: n });
  if (linkOf(item)) row.push({ text: "原始貼文", url: linkOf(item) });
  return row.length ? { inline_keyboard: [row] } : undefined;
}

const editButton = (item, ctx, text = "✏️ 編輯") => ({ text, callback_data: `ed:${item.id}:${ctx}` });

/** 編輯來源 → 事件 source。d＝每日推播卡、e＝從推播卡展開的獨立編輯卡（同屬每日）、p＝深讀時段、r＝/read */
const EDIT_SOURCE = { d: SOURCE.DAILY, e: SOURCE.DAILY, p: SOURCE.DEEP, r: SOURCE.READ };
const IMP_FIELDS = LEVELS;

/** 編輯面板：消化方式、重要度、分類（5 類）＋返回；目前值打 ✅ */
export function editKeyboard(item, ctx) {
  const mark = (on, t) => (on ? "✅ " : "") + t;
  const cur = db.depthOf(item);
  const b = (text, v) => ({ text, callback_data: `eu:${item.id}:${ctx}:${v}` });
  const rows = [
    [b(mark(cur === DEPTH.QUICK, "⚡ 快讀"), "dq"), b(mark(cur === DEPTH.DEEP, "📖 深讀"), "dd")],
    IMP_FIELDS.map((l, i) => b(mark(item.importance === l, `重要度 ${l}`), `i${i}`)),
  ];
  for (let i = 0; i < TAGS.length; i += 2) rows.push(TAGS.slice(i, i + 2).map((t, j) => b(mark(item.selected_tag === t, t), `t${i + j}`)));
  rows.push([{ text: "↩️ 返回", callback_data: `ex:${item.id}:${ctx}` }]);
  return { inline_keyboard: rows };
}

/**
 * 導讀卡：看完了／放生／下次再說＋連結列。
 * ctx：r＝/read 展開（下次再說回清單；多一顆切換深度，深讀項目多一顆「設為進行中」）、p＝深讀時段展開（下次再說保留進行中）
 */
export function readingKeyboard(item, ctx = "r") {
  const rows = [[
    { text: "✅ 看完了", callback_data: `rd:${item.id}:${ctx}` },
    { text: "🫳 放生", callback_data: `rr:${item.id}:${ctx}` },
    { text: "⏭ 下次再說", callback_data: ctx === "p" ? `sd:${item.id}` : `sb:${item.importance}:${item.id}` },
  ]];
  if (ctx === "r") {
    const row = [];
    if (db.depthOf(item) === DEPTH.DEEP && !item.in_progress_at) row.push({ text: "📌 設為進行中", callback_data: `ip:${item.id}` });
    row.push(editButton(item, ctx));
    rows.push(row);
  } else if (ctx === "p") rows.push([editButton(item, ctx)]);
  else if (ctx === "e") return { inline_keyboard: [[editButton(item, ctx)], ...(doneButtons(item)?.inline_keyboard ?? [])] };
  const links = doneButtons(item);
  if (links) rows.push(...links.inline_keyboard);
  return { inline_keyboard: rows };
}

/** 每日推播卡：每則一列三顆按鈕，按鈕前加編號對應內文 */
export function pushKeyboard(items) {
  return {
    inline_keyboard: [
      ...items.map((it, i) => [
        { text: `${i + 1} ✅ 看完了`, callback_data: `rd:${it.id}:d` },
        { text: `${i + 1} 🫳 放生`, callback_data: `rr:${it.id}:d` },
        { text: `${i + 1} ⏭ 下次再說`, callback_data: `sk:${it.id}` },
      ]),
      // 編輯鈕獨立一列，避免每則一列塞 4 顆按鈕
      items.map((it, i) => editButton(it, "d", `✏️ 編輯 ${i + 1}`)),
    ],
  };
}

const parseArr = (v) => { try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return []; } };

/** 每日推播訊息：最多 3 則，每則標題、分類列、一句話、前 3 條重點、連結；整則不超過 4096 字 */
export function formatPush(items) {
  const per = Math.floor((TG_LIMIT - 40) / items.length) - 4;
  const blocks = items.map((it, i) => {
    const kp = parseArr(it.key_points).slice(0, 3);
    const lines = [`${i + 1}. ⚡ ${it.title || itemTitle(it)}`, `${it.selected_tag || "其他"}｜${it.importance || "—"}｜${it.platform || "其他"}`];
    if (it.one_liner || it.summary) lines.push(it.one_liner || it.summary);
    if (kp.length) lines.push(...kp.map((p) => `• ${p}`));
    const link = linkOf(it) ? `\n🔗 ${linkOf(it)}` : "";
    return clip(lines.join("\n"), Math.max(per - link.length, 100)) + link;
  });
  return clip(`☀️ 今天的 ${items.length} 則快讀收藏\n\n` + blocks.join("\n\n"));
}

/** 診斷日誌只記狀態碼 */
export async function safeSync(env, d) {
  if (!d.sync) return;
  try { await d.sync(env); } catch (e) {
    console.error(JSON.stringify({ ev: "sync_error", status: e?.status ?? null }));
  }
}

/** /read 展開一則導讀卡（不改資料） */
export async function sendReadingCard(env, d, chat, item, ctx = "r") {
  await d.tg.sendMessage(chat, formatReading(item), { reply_markup: readingKeyboard(item, ctx) });
}

/** 深讀時段訊息：上次挑的（進行中）在上，下面是候選；每則一顆標題按鈕 */
export function formatDeepSession(inProgress, candidates) {
  const lines = ["📖 深讀時段"];
  if (inProgress.length) lines.push("", "🚧 上次挑的（進行中）", ...inProgress.map((it, i) => `${i + 1}. ${itemTitle(it)}`));
  if (candidates.length) lines.push("", `這次可以挑（重要度高→收藏最早，最多 ${DEEP_LIST} 則）`, ...candidates.map((it, i) => `${i + 1}. 【${it.importance || "—"}】${itemTitle(it)}`));
  lines.push("", `點標題展開導讀卡；進行中最多 ${db.MAX_IN_PROGRESS} 則。`);
  return clip(lines.join("\n"));
}

export function deepSessionKeyboard(inProgress, candidates) {
  const btn = (it, mark) => [{ text: `${mark}${itemTitle(it)}`.slice(0, 40), callback_data: `dv:${it.id}` }];
  return { inline_keyboard: [...inProgress.map((it) => btn(it, "🚧 ")), ...candidates.map((it) => btn(it, ""))] };
}

/** 深讀時段（台灣週二、週四 20:30 與週六 10:00）：同步 → 進行中＋候選一則訊息；兩者都沒有就不發 */
export async function pushDeepSession(env, d) {
  await safeSync(env, d);
  const [inProgress, candidates] = await Promise.all([db.listInProgress(env.DB), db.listDeepCandidates(env.DB, DEEP_LIST)]);
  if (!inProgress.length && !candidates.length) return;
  await d.tg.sendMessage(ownerId(env), formatDeepSession(inProgress, candidates), { reply_markup: deepSessionKeyboard(inProgress, candidates) });
}

/** 每日推播：同步 → 取最多 3 則 → 一則訊息送出 → 舊推播卡失效、記 last_pushed_at／push_message_id／pushed 事件。沒有待閱讀就不發。 */
export async function pushDaily(env, d) {
  await safeSync(env, d);
  const list = await db.nextToReadList(env.DB, DAILY_COUNT);
  if (!list.length) return;
  const sent = await d.tg.sendMessage(ownerId(env), formatPush(list), { reply_markup: pushKeyboard(list) });
  await db.clearPushCards(env.DB);
  const now = new Date().toISOString();
  for (const it of list) {
    await db.update(env.DB, it.id, { last_pushed_at: now, push_message_id: sent?.message_id ?? null });
    await logEvent(env, it.id, EVENT.PUSHED, SOURCE.DAILY);
  }
}

/** /read：先選 ⚡快讀／📖深讀／🫳已放生 */
export async function handleReadCommand(env, d, chat) {
  await safeSync(env, d);
  const [quick, deep, released] = await Promise.all([db.countUnreadByDepth(env.DB, DEPTH.QUICK), db.countUnreadByDepth(env.DB, DEPTH.DEEP), db.countByStatus(env.DB, STATUS.RELEASED)]);
  if (!quick && !deep && !released) return void (await d.tg.sendMessage(chat, "目前沒有待閱讀的收藏。"));
  const total = quick + deep;
  await d.tg.sendMessage(chat, total ? `要讀哪一類的收藏？（待閱讀 ${total} 則）` : "目前沒有待閱讀的收藏，可以看看放生過的。", {
    reply_markup: { inline_keyboard: [[{ text: `⚡ 快讀 (${quick})`, callback_data: "rt:q" }, { text: `📖 深讀 (${deep})`, callback_data: "rt:d" }], [{ text: `🫳 已放生 (${released})`, callback_data: "rx" }]] },
  });
}

/** 選定快讀或深讀後，再選重要度 */
async function showDepthLevels(env, d, chat, depth) {
  const c = await db.countUnreadByImportance(env.DB, depth);
  const total = LEVELS.reduce((s, l) => s + c[l], 0);
  if (!total) return void (await d.tg.sendMessage(chat, `目前沒有待閱讀的${db.depthLabel(depth)}收藏。`));
  await d.tg.sendMessage(chat, `${db.depthLabel(depth)}：要讀哪一級的收藏？（${total} 則）`, {
    reply_markup: { inline_keyboard: [LEVELS.map((l) => ({ text: `${l} (${c[l]})`, callback_data: `rl:${DCODE[depth]}:${l}` }))] },
  });
}

async function showLevel(env, d, chat, depth, level) {
  const total = (await db.countUnreadByImportance(env.DB, depth))[level];
  const rows = await db.listUnreadByImportance(env.DB, level, 5, depth);
  if (!rows.length) return void (await d.tg.sendMessage(chat, `${db.depthLabel(depth)}重要度「${level}」目前沒有待閱讀的收藏。`));
  const more = total - rows.length;
  const mark = (r) => (r.in_progress_at ? "🚧 " : "");
  const text = clip(`${db.depthLabel(depth)}重要度「${level}」待閱讀（收藏最早的在前）：\n` + rows.map((r, i) => `${i + 1}. ${mark(r)}${itemTitle(r)}`).join("\n") + (more > 0 ? `\n還有 ${more} 筆` : ""));
  await d.tg.sendMessage(chat, text, { reply_markup: { inline_keyboard: rows.map((r) => [{ text: itemTitle(r).slice(0, 20), callback_data: `rv:${r.id}` }]) } });
}

const RELEASED_LIMIT = 10;
async function showReleased(env, d, chat) {
  const total = await db.countByStatus(env.DB, STATUS.RELEASED);
  const rows = await db.listReleased(env.DB, RELEASED_LIMIT);
  if (!rows.length) return void (await d.tg.sendMessage(chat, "目前沒有放生的收藏。"));
  const more = total - rows.length;
  const text = clip("已放生（最近放生的在前），點一下可救回待閱讀：\n" + rows.map((r, i) => `${i + 1}. ${itemTitle(r)}`).join("\n") + (more > 0 ? `\n還有 ${more} 筆較早放生的` : ""));
  await d.tg.sendMessage(chat, text, { reply_markup: { inline_keyboard: rows.map((r) => [{ text: `↩️ ${itemTitle(r).slice(0, 18)}`, callback_data: `rb:${r.id}` }]) } });
}

/** 推播卡上把某則的按鈕列換成結果（其他則的按鈕保留） */
async function markPushRow(d, cb, itemId, label) {
  const kb = cb.message?.reply_markup?.inline_keyboard;
  if (!Array.isArray(kb)) return;
  const mine = (b) => b?.callback_data === `sk:${itemId}` || b?.callback_data === `rd:${itemId}:d` || b?.callback_data === `rr:${itemId}:d`;
  const idx = kb.findIndex((row) => row.some(mine));
  if (idx < 0) return;
  const no = String(kb[idx][0]?.text || "").match(/^\d+/)?.[0];
  const next = kb
    .map((row, i) => (i === idx ? [{ text: `${no ? no + " " : ""}${label}`, callback_data: "nop" }] : row.filter((b) => b?.callback_data !== `ed:${itemId}:d`)))
    .filter((row) => row.length);
  await d.tg.editReplyMarkup(cb.message.chat.id, cb.message.message_id, { inline_keyboard: next }).catch(() => {});
}

const STALE = { [STATUS.READ]: "這筆已經讀完了", [STATUS.CANCELLED]: "這筆已取消收藏", [STATUS.RELEASED]: "這筆已經放生了" };

/** 看完了／放生：先改 Notion，成功才改 D1；失敗維持待閱讀並提示重試 */
const FINISH = {
  rd: { status: STATUS.READ, event: EVENT.DONE, done: "✅ 已看完", fail: "標記看完時 Notion 沒有回應成功，這筆還是待閱讀，沒有遺失。請稍後再按一次「✅ 看完了」。", log: "mark_read_error" },
  rr: { status: STATUS.RELEASED, event: EVENT.RELEASED, done: "🫳 已放生", fail: "放生時 Notion 沒有回應成功，這筆還是待閱讀，沒有遺失。請稍後再按一次「🫳 放生」。", log: "release_error" },
};

async function finish(kind, item, src, cb, env, d) {
  const chat = cb.message.chat.id, msgId = cb.message.message_id;
  const f = FINISH[kind];
  // 舊版卡片的 callback 沒帶來源：由是否為該則目前的推播卡判斷
  const fromPush = src ? src === "d" : item.push_message_id === msgId;
  const source = fromPush ? SOURCE.DAILY : src === "p" ? SOURCE.DEEP : SOURCE.READ;
  try {
    if (item.notion_page_id) await d.setStatus(env, item.notion_page_id, f.status);
  } catch (e) {
    console.error(JSON.stringify({ ev: f.log, status: e?.status ?? null }));
    await d.tg.answerCallback(cb.id, "Notion 沒有更新成功");
    return void (await d.tg.sendMessage(chat, f.fail));
  }
  // 看完或放生：一併清掉深讀「進行中」
  const fields = { status: f.status, read_at: f.status === STATUS.READ ? new Date().toISOString() : null, in_progress_at: null };
  if (item.push_message_id != null) fields.push_message_id = null;
  await db.update(env.DB, item.id, fields);
  await logEvent(env, item.id, f.event, source);
  if (fromPush) {
    await d.tg.answerCallback(cb.id, `${f.done}：${itemTitle(item).slice(0, 30)}`);
    return markPushRow(d, cb, item.id, f.done);
  }
  await d.tg.answerCallback(cb.id);
  await d.tg.editText(chat, msgId, `${f.done}\n${itemTitle(item)}`).catch(() => {});
  const links = doneButtons(item);
  if (links) await d.tg.editReplyMarkup(chat, msgId, links).catch(() => {});
}

/** 救回：已放生 → 已歸檔（先改 Notion，成功才改 D1） */
async function revive(item, cb, env, d) {
  const chat = cb.message.chat.id;
  if (item.status !== STATUS.RELEASED) {
    const why = item.status === STATUS.DONE ? "這筆已經在待閱讀了" : STALE[item.status] || "這筆不能救回";
    return void (await d.tg.answerCallback(cb.id, why));
  }
  try {
    if (item.notion_page_id) await d.setStatus(env, item.notion_page_id, STATUS.DONE);
  } catch (e) {
    console.error(JSON.stringify({ ev: "revive_error", status: e?.status ?? null }));
    await d.tg.answerCallback(cb.id, "Notion 沒有更新成功");
    return void (await d.tg.sendMessage(chat, "救回時 Notion 沒有回應成功，這筆還是放生狀態。請稍後再從 /read 的「已放生」重試。"));
  }
  await db.update(env.DB, item.id, { status: STATUS.DONE, read_at: null });
  await logEvent(env, item.id, EVENT.REVIVED, SOURCE.READ);
  await d.tg.answerCallback(cb.id, "已救回待閱讀");
  await d.tg.sendMessage(chat, `↩️ 已救回待閱讀\n${itemTitle(item)}`, doneButtons(item) ? { reply_markup: doneButtons(item) } : {});
}

/** 消化方式寫回 Notion：資料庫有「消化方式」select 欄位才寫；任何失敗只記 log，不影響主流程（D1 為準） */
export async function syncDepthToNotion(env, d, item, depth, supported) {
  if (!item.notion_page_id || !d.setDepth) return;
  try {
    const ok = supported ?? (d.depthSupported ? await d.depthSupported(env) : false);
    if (ok) await d.setDepth(env, item.notion_page_id, depth);
  } catch (e) {
    console.error(JSON.stringify({ ev: "notion_depth_error", status: e?.status ?? null }));
  }
}

/** 挑成進行中：最多 2 則。回傳 "ok"（新挑中）／"already"（本來就在進行中）／"full"（已滿） */
async function pickInProgress(env, item, source) {
  if (item.in_progress_at) return "already";
  if ((await db.countInProgress(env.DB)) >= db.MAX_IN_PROGRESS) return "full";
  await db.update(env.DB, item.id, { in_progress_at: new Date().toISOString() });
  await logEvent(env, item.id, EVENT.PICKED, source);
  return "ok";
}

/** 進行中已滿：提示先替舊的決定去向，附進行中標題按鈕可直接打開 */
async function sayFull(env, d, cb, chat) {
  const cur = await db.listInProgress(env.DB);
  await d.tg.answerCallback(cb.id, `進行中已有 ${db.MAX_IN_PROGRESS} 則，先替舊的決定去向`);
  await d.tg.sendMessage(chat, `進行中已有 ${db.MAX_IN_PROGRESS} 則，不能再挑新的。請先替舊的決定去向（✅ 看完了／🫳 放生；⏭ 下次再說會保留進行中）：\n` + cur.map((it, i) => `${i + 1}. ${itemTitle(it)}`).join("\n"), {
    reply_markup: { inline_keyboard: cur.map((it) => [{ text: `🚧 ${itemTitle(it)}`.slice(0, 40), callback_data: `dv:${it.id}` }]) },
  });
}

/** dv：深讀時段點標題 → 設進行中、記 picked，展開完整導讀卡 */
async function openDeep(item, cb, env, d, chat) {
  if (db.depthOf(item) !== DEPTH.DEEP) return void (await d.tg.answerCallback(cb.id, "這筆已改成快讀，不在深讀清單了"));
  const r = await pickInProgress(env, item, SOURCE.DEEP);
  if (r === "full") return sayFull(env, d, cb, chat);
  await d.tg.answerCallback(cb.id, r === "ok" ? "已設為進行中" : undefined);
  await sendReadingCard(env, d, chat, await db.getItem(env.DB, item.id), "p");
}

/** ip：/read 展開的深讀導讀卡上「設為進行中」 */
async function markInProgress(item, cb, env, d, chat, msgId) {
  if (db.depthOf(item) !== DEPTH.DEEP) return void (await d.tg.answerCallback(cb.id, "只有深讀可以設為進行中"));
  const r = await pickInProgress(env, item, SOURCE.READ);
  if (r === "full") return sayFull(env, d, cb, chat);
  await d.tg.answerCallback(cb.id, r === "ok" ? "已設為進行中" : "本來就在進行中");
  const fresh = await db.getItem(env.DB, item.id);
  await d.tg.editText(chat, msgId, formatReading(fresh), readingKeyboard(fresh, "r")).catch(() => {});
}

/** sd：深讀時段導讀卡的「下次再說」——保留進行中，只記事件 */
async function snoozeDeep(item, cb, env, d, chat, msgId) {
  await logEvent(env, item.id, EVENT.SNOOZED, SOURCE.DEEP);
  await d.tg.answerCallback(cb.id, "好，下次再說（仍在進行中）");
  await d.tg.editText(chat, msgId, `⏭ 下次再說（仍在進行中）\n${itemTitle(item)}`, doneButtons(item) ?? { inline_keyboard: [] }).catch(() => {});
}

/** dt：導讀卡切換快讀／深讀；切成快讀會清掉進行中 */
async function toggleDepth(item, ctx, cb, env, d, chat, msgId) {
  const next = db.depthOf(item) === DEPTH.DEEP ? DEPTH.QUICK : DEPTH.DEEP;
  await db.update(env.DB, item.id, { depth: next, ...(next === DEPTH.QUICK ? { in_progress_at: null } : {}) });
  await logEvent(env, item.id, EVENT.DEPTH_CHANGED, ctx === "p" ? SOURCE.DEEP : SOURCE.READ);
  await d.tg.answerCallback(cb.id, `已改成${db.depthLabel(next)}`);
  const fresh = await db.getItem(env.DB, item.id);
  await d.tg.editText(chat, msgId, formatReading(fresh), readingKeyboard(fresh, ctx === "p" ? "p" : "r")).catch(() => {});
  await syncDepthToNotion(env, d, fresh, next);
}

/** ed：打開編輯面板。推播卡（d）有多則，改成另外送一張獨立卡（e）來編輯；其餘原地換成面板 */
async function openEdit(item, ctx, cb, env, d, chat, msgId) {
  await d.tg.answerCallback(cb.id);
  if (ctx === "d") return void (await d.tg.sendMessage(chat, formatReading(item), { reply_markup: editKeyboard(item, "e") }));
  await d.tg.editText(chat, msgId, formatReading(item), editKeyboard(item, ctx)).catch(() => {});
}

/** ex：不改，返回原卡片 */
async function closeEdit(item, ctx, cb, env, d, chat, msgId) {
  await d.tg.answerCallback(cb.id);
  await d.tg.editText(chat, msgId, formatReading(item), cardKeyboard(item, ctx)).catch(() => {});
}

const cardKeyboard = (item, ctx) => (ctx === "d" ? editKeyboard(item, "e") : readingKeyboard(item, ctx));

/**
 * eu：套用一項編輯（v＝dq／dd／i<序>／t<序>）。
 * 重要度、分類：先 PATCH Notion，成功才改 D1，失敗提示重試；消化方式：改 D1，Notion 有「消化方式」欄位才同步。
 * 改完回到原卡片並顯示新屬性；記 edited（重要度、分類）或 depth_changed（消化方式），source 依入口。
 */
async function applyEdit(item, ctx, v, cb, env, d, chat, msgId) {
  const source = EDIT_SOURCE[ctx] ?? SOURCE.READ;
  const kind = v?.[0], idx = Number(v?.slice(1));
  let fields, prop, name;
  if (kind === "d") {
    const next = v === "dd" ? DEPTH.DEEP : DEPTH.QUICK;
    if (db.depthOf(item) !== next) fields = { depth: next, depth_rubric: db.DEPTH_RUBRIC, ...(next === DEPTH.QUICK ? { in_progress_at: null } : {}) };
  } else if (kind === "i" && IMP_FIELDS[idx]) {
    name = IMP_FIELDS[idx]; prop = "重要度";
    if (item.importance !== name) fields = { importance: name };
  } else if (kind === "t" && TAGS[idx]) {
    name = TAGS[idx]; prop = "標籤";
    if (item.selected_tag !== name) fields = { selected_tag: name };
  } else return void (await d.tg.answerCallback(cb.id));
  if (!fields) { await d.tg.answerCallback(cb.id, "沒有變更"); return closeEdit(item, ctx, cb, env, d, chat, msgId); }
  if (prop) {
    try {
      if (item.notion_page_id) await d.setSelect(env, item.notion_page_id, prop, name);
    } catch (e) {
      console.error(JSON.stringify({ ev: "edit_error", prop, status: e?.status ?? null }));
      await d.tg.answerCallback(cb.id, "Notion 沒有更新成功");
      return void (await d.tg.sendMessage(chat, `修改${prop}時 Notion 沒有回應成功，這筆維持原本的設定，沒有遺失。請稍後再按一次「✏️ 編輯」重試。`));
    }
  }
  await db.update(env.DB, item.id, fields);
  await logEvent(env, item.id, kind === "d" ? EVENT.DEPTH_CHANGED : EVENT.EDITED, source);
  const fresh = await db.getItem(env.DB, item.id);
  await d.tg.answerCallback(cb.id, `已改成${kind === "d" ? db.depthLabel(fields.depth) : name}`);
  await d.tg.editText(chat, msgId, formatReading(fresh), cardKeyboard(fresh, ctx)).catch(() => {});
  if (kind === "d") await syncDepthToNotion(env, d, fresh, fields.depth);
}

/** rt／rl／rx／rv／rd／rr／sk／sb／sd／rb／ip／dv／dt／nop 的分流 */
export async function handleReadingCallback(kind, arg, arg2, cb, env, d, arg3) {
  const chat = cb.message?.chat?.id, msgId = cb.message?.message_id;
  if (!chat || kind === "nop") return void (await d.tg.answerCallback(cb.id));
  if (kind === "rx") {
    await d.tg.answerCallback(cb.id);
    return showReleased(env, d, chat);
  }
  if (kind === "rt") {
    if (!DFROM[arg]) return void (await d.tg.answerCallback(cb.id));
    await d.tg.answerCallback(cb.id);
    return showDepthLevels(env, d, chat, DFROM[arg]);
  }
  if (kind === "rl") {
    // rl:<q|d>:<重要度>；舊版卡片是 rl:<重要度>（當作快讀）
    const depth = DFROM[arg] ?? DEPTH.QUICK, level = DFROM[arg] ? arg2 : arg;
    if (!LEVELS.includes(level)) return void (await d.tg.answerCallback(cb.id));
    await d.tg.answerCallback(cb.id);
    return showLevel(env, d, chat, depth, level);
  }
  if (kind === "sb") {
    if (!LEVELS.includes(arg)) return void (await d.tg.answerCallback(cb.id));
    let depth = DEPTH.QUICK;
    if (arg2) {
      const it = await db.getItem(env.DB, Number(arg2));
      if (it) depth = db.depthOf(it);
      if (it?.status === STATUS.DONE) await logEvent(env, it.id, EVENT.SNOOZED, SOURCE.READ);
    }
    await d.tg.answerCallback(cb.id);
    return showLevel(env, d, chat, depth, arg);
  }
  const item = await db.getItem(env.DB, Number(arg));
  if (!item) return void (await d.tg.answerCallback(cb.id, "找不到這筆收藏"));
  if (kind === "rb") return revive(item, cb, env, d);
  if (STALE[item.status]) return void (await d.tg.answerCallback(cb.id, STALE[item.status]));
  if (item.status !== STATUS.DONE) return void (await d.tg.answerCallback(cb.id, "這筆還不能閱讀"));

  if (kind === "rv") {
    await d.tg.answerCallback(cb.id);
    return sendReadingCard(env, d, chat, item);
  }
  if (kind === "rd" || kind === "rr") return finish(kind, item, arg2, cb, env, d);
  if (kind === "dv") return openDeep(item, cb, env, d, chat);
  if (kind === "ip") return markInProgress(item, cb, env, d, chat, msgId);
  if (kind === "sd") return snoozeDeep(item, cb, env, d, chat, msgId);
  if (kind === "ed") return openEdit(item, arg2, cb, env, d, chat, msgId);
  if (kind === "ex") return closeEdit(item, arg2, cb, env, d, chat, msgId);
  if (kind === "eu") return applyEdit(item, arg2, arg3, cb, env, d, chat, msgId);
  if (kind === "dt") return toggleDepth(item, arg2, cb, env, d, chat, msgId);
  // sk：只在該則目前的推播卡上有效；只更新 last_pushed_at（排到同級最後），不補推下一則
  if (item.push_message_id !== msgId) return void (await d.tg.answerCallback(cb.id, "這張推播卡已經過期，請用最新的那張"));
  await db.update(env.DB, item.id, { last_pushed_at: new Date().toISOString(), push_message_id: null });
  await logEvent(env, item.id, EVENT.SNOOZED, SOURCE.DAILY);
  await d.tg.answerCallback(cb.id, "好，下次再說");
  await markPushRow(d, cb, item.id, "⏭ 下次再說");
}
