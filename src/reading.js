import * as db from "./db.js";
import { formatReading, clip, TG_LIMIT } from "./telegram.js";
import { itemTitle } from "./notion.js";

const LEVELS = ["高", "中", "低"];
export const DAILY_COUNT = 3;
const { EVENT, SOURCE, STATUS } = db;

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

/** /read 展開的導讀卡：看完了／放生／下次再說（回到該級清單）＋連結列 */
export function readingKeyboard(item) {
  const rows = [[
    { text: "✅ 看完了", callback_data: `rd:${item.id}:r` },
    { text: "🫳 放生", callback_data: `rr:${item.id}:r` },
    { text: "⏭ 下次再說", callback_data: `sb:${item.importance}:${item.id}` },
  ]];
  const links = doneButtons(item);
  if (links) rows.push(...links.inline_keyboard);
  return { inline_keyboard: rows };
}

/** 每日推播卡：每則一列三顆按鈕，按鈕前加編號對應內文 */
export function pushKeyboard(items) {
  return {
    inline_keyboard: items.map((it, i) => [
      { text: `${i + 1} ✅ 看完了`, callback_data: `rd:${it.id}:d` },
      { text: `${i + 1} 🫳 放生`, callback_data: `rr:${it.id}:d` },
      { text: `${i + 1} ⏭ 下次再說`, callback_data: `sk:${it.id}` },
    ]),
  };
}

const parseArr = (v) => { try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return []; } };

/** 每日推播訊息：最多 3 則，每則標題、分類列、一句話、前 3 條重點、連結；整則不超過 4096 字 */
export function formatPush(items) {
  const per = Math.floor((TG_LIMIT - 40) / items.length) - 4;
  const blocks = items.map((it, i) => {
    const kp = parseArr(it.key_points).slice(0, 3);
    const lines = [`${i + 1}. 📖 ${it.title || itemTitle(it)}`, `${it.selected_tag || "其他"}｜${it.importance || "—"}｜${it.platform || "其他"}`];
    if (it.one_liner || it.summary) lines.push(it.one_liner || it.summary);
    if (kp.length) lines.push(...kp.map((p) => `• ${p}`));
    const link = linkOf(it) ? `\n🔗 ${linkOf(it)}` : "";
    return clip(lines.join("\n"), Math.max(per - link.length, 100)) + link;
  });
  return clip(`☀️ 今天的 ${items.length} 則收藏\n\n` + blocks.join("\n\n"));
}

/** 診斷日誌只記狀態碼 */
export async function safeSync(env, d) {
  if (!d.sync) return;
  try { await d.sync(env); } catch (e) {
    console.error(JSON.stringify({ ev: "sync_error", status: e?.status ?? null }));
  }
}

/** /read 展開一則導讀卡（不改資料） */
export async function sendReadingCard(env, d, chat, item) {
  await d.tg.sendMessage(chat, formatReading(item), { reply_markup: readingKeyboard(item) });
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

/** /read：三顆重要度按鈕＋已放生清單 */
export async function handleReadCommand(env, d, chat) {
  await safeSync(env, d);
  const c = await db.countUnreadByImportance(env.DB);
  const released = await db.countByStatus(env.DB, STATUS.RELEASED);
  const total = LEVELS.reduce((s, l) => s + c[l], 0);
  if (!total && !released) return void (await d.tg.sendMessage(chat, "目前沒有待閱讀的收藏。"));
  await d.tg.sendMessage(chat, total ? `要讀哪一級的收藏？（待閱讀 ${total} 則）` : "目前沒有待閱讀的收藏，可以看看放生過的。", {
    reply_markup: { inline_keyboard: [LEVELS.map((l) => ({ text: `${l} (${c[l]})`, callback_data: `rl:${l}` })), [{ text: `🫳 已放生 (${released})`, callback_data: "rx" }]] },
  });
}

async function showLevel(env, d, chat, level) {
  const total = (await db.countUnreadByImportance(env.DB))[level];
  const rows = await db.listUnreadByImportance(env.DB, level, 5);
  if (!rows.length) return void (await d.tg.sendMessage(chat, `重要度「${level}」目前沒有待閱讀的收藏。`));
  const more = total - rows.length;
  const text = clip(`重要度「${level}」待閱讀（收藏最早的在前）：\n` + rows.map((r, i) => `${i + 1}. ${itemTitle(r)}`).join("\n") + (more > 0 ? `\n還有 ${more} 筆` : ""));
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
  const next = kb.map((row, i) => (i === idx ? [{ text: `${no ? no + " " : ""}${label}`, callback_data: "nop" }] : row));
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
  try {
    if (item.notion_page_id) await d.setStatus(env, item.notion_page_id, f.status);
  } catch (e) {
    console.error(JSON.stringify({ ev: f.log, status: e?.status ?? null }));
    await d.tg.answerCallback(cb.id, "Notion 沒有更新成功");
    return void (await d.tg.sendMessage(chat, f.fail));
  }
  const fields = { status: f.status, read_at: f.status === STATUS.READ ? new Date().toISOString() : null };
  if (item.push_message_id != null) fields.push_message_id = null;
  await db.update(env.DB, item.id, fields);
  await logEvent(env, item.id, f.event, fromPush ? SOURCE.DAILY : SOURCE.READ);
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

/** rl／rx／rv／rd／rr／sk／sb／rb／nop 的分流 */
export async function handleReadingCallback(kind, arg, arg2, cb, env, d) {
  const chat = cb.message?.chat?.id, msgId = cb.message?.message_id;
  if (!chat || kind === "nop") return void (await d.tg.answerCallback(cb.id));
  if (kind === "rx") {
    await d.tg.answerCallback(cb.id);
    return showReleased(env, d, chat);
  }
  if (kind === "rl" || kind === "sb") {
    if (!LEVELS.includes(arg)) return void (await d.tg.answerCallback(cb.id));
    if (kind === "sb" && arg2) {
      const it = await db.getItem(env.DB, Number(arg2));
      if (it?.status === STATUS.DONE) await logEvent(env, it.id, EVENT.SNOOZED, SOURCE.READ);
    }
    await d.tg.answerCallback(cb.id);
    return showLevel(env, d, chat, arg);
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
  // sk：只在該則目前的推播卡上有效；只更新 last_pushed_at（排到同級最後），不補推下一則
  if (item.push_message_id !== msgId) return void (await d.tg.answerCallback(cb.id, "這張推播卡已經過期，請用最新的那張"));
  await db.update(env.DB, item.id, { last_pushed_at: new Date().toISOString(), push_message_id: null });
  await logEvent(env, item.id, EVENT.SNOOZED, SOURCE.DAILY);
  await d.tg.answerCallback(cb.id, "好，下次再說");
  await markPushRow(d, cb, item.id, "⏭ 下次再說");
}
