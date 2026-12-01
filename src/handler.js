import { extractUrl, fetchPage } from "./fetcher.js";
import { summarize, friendlyGeminiError, TAGS } from "./gemini.js";
import { createTelegram, keyboard, pickPhoto, IMPORTANCE } from "./telegram.js";
import { archiveToNotion } from "./notion.js";
import * as db from "./db.js";

const defaultDeps = (env) => ({ tg: createTelegram(env), summarize, fetchPage, archive: archiveToNotion });

function summaryMessage(item, r) {
  const lines = [`📌 ${item.title || "收藏"}`, "", r.summary];
  if (r.needsScreenshot) lines.push("", `📷 建議補一張截圖：${r.reason}`, "直接傳下一張照片給我，我會重新整理摘要。");
  else if (r.reason) lines.push("", `ℹ️ ${r.reason}`);
  lines.push("", "請選擇標籤與重要度（兩個都選好才會歸檔）：");
  return lines.join("\n");
}

async function present(env, d, item, r) {
  await db.setSummary(env.DB, item.id, { summary: r.summary, tags: r.tags, needsScreenshot: r.needsScreenshot });
  const fresh = await db.getItem(env.DB, item.id);
  const sent = await d.tg.sendMessage(item.chat_id, summaryMessage(fresh, r), { reply_markup: keyboard(fresh, TAGS) });
  await db.update(env.DB, item.id, { bot_message_id: sent.message_id });
}

async function failSummary(d, item, why) {
  await d.tg.sendMessage(item.chat_id, `${why}\n已先存成「未摘要」，內容沒有遺失。`);
}

async function handleText(msg, env, d) {
  const text = (msg.text || msg.caption || "").trim();
  if (!text) return;
  if (text.startsWith("/start")) return void (await d.tg.sendMessage(msg.chat.id, "把 IG／FB／Threads 貼文用分享丟給我，或直接貼網址、文字、截圖，我會整理摘要請你確認標籤後歸檔到 Notion。"));
  const url = extractUrl(text);
  const rest = url ? text.replace(url, "").trim() : text;
  const item = await db.createItem(env.DB, { chat_id: msg.chat.id, message_id: msg.message_id, url, raw_text: rest });
  if (!item) return; // 重複更新
  let content = rest;
  if (url) {
    const page = await d.fetchPage(url);
    if (page.ok) {
      content = [page.title && `標題：${page.title}`, page.description, rest].filter(Boolean).join("\n");
      await db.update(env.DB, item.id, { title: page.title || null, raw_text: content });
      item.title = page.title;
    } else if (!rest) {
      return failSummary(d, item, `抓不到這則連結的內容（${page.reason}）。你可以直接貼文字或傳截圖給我。`);
    }
  }
  try {
    const r = await d.summarize(env, content, null);
    await present(env, d, item, r);
  } catch (e) {
    await failSummary(d, item, friendlyGeminiError(e));
  }
}

async function handlePhoto(msg, env, d) {
  const chat = msg.chat.id;
  const caption = (msg.caption || "").trim();
  let item = await db.findAwaitingScreenshot(env.DB, chat);
  let image;
  try {
    image = await d.tg.downloadPhoto(pickPhoto(msg.photo));
  } catch {
    return void (await d.tg.sendMessage(chat, "下載截圖失敗，請再傳一次。"));
  }
  if (!item) item = await db.createItem(env.DB, { chat_id: chat, message_id: msg.message_id, raw_text: caption || null });
  if (!item) return;
  const text = [item.raw_text, caption && caption !== item.raw_text ? caption : ""].filter(Boolean).join("\n");
  try {
    const r = await d.summarize(env, text, image);
    r.needsScreenshot = false; // 已補過截圖，不再追問
    await present(env, d, item, r);
  } catch (e) {
    await db.update(env.DB, item.id, { awaiting_screenshot: 0 });
    await failSummary(d, item, friendlyGeminiError(e));
  }
}

async function tryArchive(env, d, item, chat) {
  const done = await d.archive(env, item).then((id) => id, () => null);
  if (!done) {
    await d.tg.sendMessage(chat, "寫入 Notion 失敗了（資料還保留在待確認，沒有遺失）。請檢查 Notion 設定後，再按一次標籤或重要度按鈕重試。");
    return false;
  }
  await db.update(env.DB, item.id, { status: db.STATUS.DONE, notion_page_id: done });
  await d.tg.sendMessage(chat, `✅ 已歸檔到 Notion\n標籤：${item.selected_tag}　重要度：${item.importance}`);
  return true;
}

async function handleCallback(cb, env, d) {
  const [kind, idStr, arg] = (cb.data || "").split(":");
  const chat = cb.message?.chat?.id;
  const msgId = cb.message?.message_id;
  const item = await db.getItem(env.DB, Number(idStr));
  if (!item || !chat) return void (await d.tg.answerCallback(cb.id));
  if (item.status === db.STATUS.DONE) return void (await d.tg.answerCallback(cb.id, "這筆已經歸檔了"));
  if (item.status !== db.STATUS.PENDING) return void (await d.tg.answerCallback(cb.id));

  if (kind === "more") {
    await d.tg.editReplyMarkup(chat, msgId, keyboard(item, TAGS, true));
    return void (await d.tg.answerCallback(cb.id));
  }
  if (kind === "t" && TAGS[Number(arg)]) item.selected_tag = TAGS[Number(arg)];
  else if (kind === "p" && IMPORTANCE.includes(arg)) item.importance = arg;
  else return void (await d.tg.answerCallback(cb.id));
  await db.update(env.DB, item.id, { selected_tag: item.selected_tag, importance: item.importance });
  await d.tg.editReplyMarkup(chat, msgId, keyboard(item, TAGS)).catch(() => {});
  await d.tg.answerCallback(cb.id);
  if (item.selected_tag && item.importance) await tryArchive(env, d, item, chat);
}

/** 處理一則 Telegram update。只接受 ALLOWED_TELEGRAM_USER_ID，其餘靜默忽略。 */
export async function handleUpdate(update, env, deps) {
  const from = update.message?.from?.id ?? update.callback_query?.from?.id;
  const allowed = String(env.ALLOWED_TELEGRAM_USER_ID ?? "").trim();
  const kind = update.callback_query ? "callback" : update.message?.photo?.length ? "photo" : update.message ? "message" : "other";
  const match = !!allowed && from != null && String(from).trim() === allowed;
  // 診斷日誌：只記布林與類型，不記 id、內文、secret
  console.log(JSON.stringify({ ev: "update", kind, hasFrom: from != null, allowedConfigured: !!allowed, match }));
  if (!match) return;
  const d = deps || defaultDeps(env);
  try {
    if (update.callback_query) await handleCallback(update.callback_query, env, d);
    else if (update.message?.photo?.length) await handlePhoto(update.message, env, d);
    else if (update.message) await handleText(update.message, env, d);
  } catch (e) {
    console.error(JSON.stringify({ ev: "handle_error", name: e?.name, msg: String(e?.message || "").slice(0, 120) }));
    const chat = update.message?.chat?.id ?? update.callback_query?.message?.chat?.id;
    if (chat) await d.tg.sendMessage(chat, "處理時發生未預期的錯誤，請稍後再試。").catch(() => {});
  }
}
