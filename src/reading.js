import * as db from "./db.js";
import { formatReading, clip } from "./telegram.js";
import { itemTitle } from "./notion.js";

const LEVELS = ["高", "中", "低"];
const CLEAR = { inline_keyboard: [] };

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

/** push：略過＝sk（送下一則）；read：略過＝sb（回到該級清單） */
export function readingKeyboard(item, mode) {
  const skip = mode === "push" ? `sk:${item.id}` : `sb:${item.importance}`;
  const rows = [[{ text: "✅ 讀了", callback_data: `rd:${item.id}` }, { text: "⏭ 略過", callback_data: skip }]];
  const links = doneButtons(item);
  if (links) rows.push(...links.inline_keyboard);
  return { inline_keyboard: rows };
}

/** 診斷日誌只記狀態碼 */
export async function safeSync(env, d) {
  if (!d.sync) return;
  try { await d.sync(env); } catch (e) {
    console.error(JSON.stringify({ ev: "sync_error", status: e?.status ?? null }));
  }
}

/** 送出一張導讀卡；push 模式另外記 last_pushed_at 與 push_message_id */
export async function sendReadingCard(env, d, chat, item, mode) {
  const sent = await d.tg.sendMessage(chat, formatReading(item), { reply_markup: readingKeyboard(item, mode) });
  if (mode === "push") await db.update(env.DB, item.id, { last_pushed_at: new Date().toISOString(), push_message_id: sent?.message_id ?? null });
}

/** 每日推播：同步 → 取下一則 → 送出。沒有待閱讀就不發訊息。 */
export async function pushDaily(env, d) {
  await safeSync(env, d);
  const next = await db.nextToRead(env.DB);
  if (!next) return;
  await sendReadingCard(env, d, Number(String(env.ALLOWED_TELEGRAM_USER_ID).trim()), next, "push");
}

/** /read：三顆重要度按鈕 */
export async function handleReadCommand(env, d, chat) {
  await safeSync(env, d);
  const c = await db.countUnreadByImportance(env.DB);
  if (!LEVELS.some((l) => c[l])) return void (await d.tg.sendMessage(chat, "目前沒有待閱讀的收藏。"));
  await d.tg.sendMessage(chat, `要讀哪一級的收藏？（待閱讀 ${LEVELS.reduce((s, l) => s + c[l], 0)} 則）`, {
    reply_markup: { inline_keyboard: [LEVELS.map((l) => ({ text: `${l} (${c[l]})`, callback_data: `rl:${l}` }))] },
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

const STALE = { [db.STATUS.READ]: "這筆已經讀完了", [db.STATUS.CANCELLED]: "這筆已取消收藏" };

/** rl／rv／rd／sk／sb 的分流 */
export async function handleReadingCallback(kind, arg, cb, env, d) {
  const chat = cb.message?.chat?.id, msgId = cb.message?.message_id;
  if (!chat) return void (await d.tg.answerCallback(cb.id));
  if (kind === "rl" || kind === "sb") {
    if (!LEVELS.includes(arg)) return void (await d.tg.answerCallback(cb.id));
    await d.tg.answerCallback(cb.id);
    return showLevel(env, d, chat, arg);
  }
  const item = await db.getItem(env.DB, Number(arg));
  if (!item) return void (await d.tg.answerCallback(cb.id, "找不到這筆收藏"));
  if (STALE[item.status]) return void (await d.tg.answerCallback(cb.id, STALE[item.status]));
  if (item.status !== db.STATUS.DONE) return void (await d.tg.answerCallback(cb.id, "這筆還不能閱讀"));

  if (kind === "rv") {
    await d.tg.answerCallback(cb.id);
    return sendReadingCard(env, d, chat, item, "read");
  }
  if (kind === "rd") {
    try {
      if (item.notion_page_id) await d.markRead(env, item.notion_page_id);
    } catch (e) {
      console.error(JSON.stringify({ ev: "mark_read_error", status: e?.status ?? null }));
      await d.tg.answerCallback(cb.id, "Notion 沒有更新成功");
      return void (await d.tg.sendMessage(chat, "標記閱讀完畢時 Notion 沒有回應成功，這筆還是待閱讀，沒有遺失。請稍後再按一次「✅ 讀了」。"));
    }
    await db.update(env.DB, item.id, { status: db.STATUS.READ, read_at: new Date().toISOString() });
    await d.tg.answerCallback(cb.id);
    await d.tg.editText(chat, msgId, `✅ 已讀完\n${itemTitle(item)}`).catch(() => {});
    const links = doneButtons(item);
    if (links) await d.tg.editReplyMarkup(chat, msgId, links).catch(() => {});
    return;
  }
  // sk：只有最新一張推播卡會送下一則
  const latest = await db.latestPushed(env.DB);
  if (item.push_message_id !== msgId || latest?.id !== item.id) return void (await d.tg.answerCallback(cb.id, "這張推播卡已經過期，請用最新的那張"));
  await db.update(env.DB, item.id, { last_pushed_at: new Date().toISOString(), push_message_id: null });
  await d.tg.answerCallback(cb.id);
  await d.tg.editText(chat, msgId, `⏭ 已略過\n${itemTitle(item)}`).catch(() => {});
  const next = await db.nextToRead(env.DB, item.id);
  if (!next) return void (await d.tg.sendMessage(chat, "沒有其他待閱讀的了。"));
  await sendReadingCard(env, d, chat, next, "push");
}
