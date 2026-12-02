import { extractUrls, normalizeUrl, platformOf, fetchPage } from "./fetcher.js";
import { summarize, friendlyGeminiError, TAGS } from "./gemini.js";
import { createTelegram, keyboard, pickPhoto, IMPORTANCE, formatSummary, pendingMenu } from "./telegram.js";
import { archiveToNotion, itemTitle } from "./notion.js";
import * as db from "./db.js";

const defaultDeps = (env) => ({ tg: createTelegram(env), summarize, fetchPage, archive: archiveToNotion });

const MAX_LINKS = 3;
const HINT = "我只收藏連結喔。把貼文分享給我或貼上連結；要補內容或存純文字，請用 /save 內容。";
const HELP = `用法：
• 把 IG／FB／Threads 貼文分享給我，或貼上連結（一次最多 3 個）
• /save 內容：補內容給待補的收藏，或存成新收藏
• 回覆我的收藏訊息並貼上文字或照片：直接補到那一筆
• /pending：看待確認的項目
• /help：顯示這份說明`;
const NO_SUPPLEMENT_DONE = "這筆已經歸檔了，不能再補內容。";
const CLEAR = { inline_keyboard: [] };

const tpe = (iso) => new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso));

async function present(env, d, item, r) {
  await db.setResult(env.DB, item.id, r);
  const fresh = await db.getItem(env.DB, item.id);
  const sent = await d.tg.sendMessage(item.chat_id, formatSummary(fresh, r), { reply_markup: keyboard(fresh, TAGS) });
  // 舊訊息的按鈕失效（callback 也會比對 bot_message_id）
  if (item.bot_message_id) await d.tg.editReplyMarkup(item.chat_id, item.bot_message_id, CLEAR).catch(() => {});
  await db.update(env.DB, item.id, { bot_message_id: sent.message_id });
}

async function failSummary(d, item, why) {
  await d.tg.sendMessage(item.chat_id, `${why}\n已先存成「未摘要」，內容沒有遺失。`);
}

/** 組給 Gemini 的內容；社群貼文的 og:title 只是「作者 on 平台」，略過 */
function composeContent(page, platform, ref) {
  const parts = [];
  if (page?.ok) {
    if (platform === "其他" && page.title) parts.push(`標題：${page.title}`);
    if (page.description) parts.push(page.description);
  }
  if (ref) parts.push(ref);
  return parts.join("\n");
}

async function processLink(env, d, { chat, messageId, idx, url, ref }) {
  const norm = normalizeUrl(url);
  const existing = await db.findByNorm(env.DB, norm);
  let item;
  if (existing && existing.status !== db.STATUS.UNSUMMARIZED) {
    return void (await d.tg.sendMessage(chat, `這則已經收藏過了（目前狀態：${existing.status}）。`));
  } else if (existing) item = existing; // 先前失敗的「未摘要」，重新處理
  else item = await db.createItem(env.DB, { chat_id: chat, message_id: messageId, idx, url, url_norm: norm, platform: platformOf(url), raw_text: ref });
  if (!item) return; // 重複更新
  const page = await d.fetchPage(url);
  if (!page.ok && !ref) return failSummary(d, item, `抓不到這則連結的內容（${page.reason}）。你可以用 /save 貼上原文文字，或傳截圖給我。`);
  const content = composeContent(page, item.platform, ref);
  await db.update(env.DB, item.id, { raw_text: content });
  try {
    await present(env, d, item, await d.summarize(env, content, null));
  } catch (e) {
    await failSummary(d, item, friendlyGeminiError(e));
  }
}

async function newCollectionFromContent(env, d, { chat, messageId, content, fileId }) {
  const urls = extractUrls(content).slice(0, MAX_LINKS);
  if (urls.length) {
    let rest = content;
    for (const u of urls) rest = rest.replace(u, "");
    rest = rest.trim();
    for (const [i, url] of urls.entries()) await processLink(env, d, { chat, messageId, idx: i, url, ref: rest });
    return;
  }
  const item = await db.createItem(env.DB, { chat_id: chat, message_id: messageId, idx: 0, platform: "其他", raw_text: content || null });
  if (!item) return;
  try {
    const image = fileId ? await d.tg.downloadPhoto(fileId) : null;
    await present(env, d, item, await d.summarize(env, content, image));
  } catch (e) {
    await failSummary(d, item, e?.kind || e?.status ? friendlyGeminiError(e) : "下載圖片失敗，請再傳一次。");
  }
}

/** 把補充內容綁到待確認的項目並重算 */
async function supplement(env, d, item, { text, fileId }) {
  if (item.status !== db.STATUS.PENDING) return void (await d.tg.sendMessage(item.chat_id, item.status === db.STATUS.DONE ? NO_SUPPLEMENT_DONE : "這筆目前不能補內容。"));
  const combined = [item.raw_text, text && `補充內容：\n${text}`].filter(Boolean).join("\n\n");
  let image = null;
  if (fileId) {
    try { image = await d.tg.downloadPhoto(fileId); } catch { return void (await d.tg.sendMessage(item.chat_id, "下載截圖失敗，請再傳一次。")); }
  }
  try {
    const r = await d.summarize(env, combined, image);
    r.needsScreenshot = false; // 已補過，不再追問
    await db.update(env.DB, item.id, { raw_text: combined });
    await present(env, d, item, r);
  } catch (e) {
    await d.tg.sendMessage(item.chat_id, `${friendlyGeminiError(e)}\n原本的收藏保持不變。`);
  }
}

async function showMenu(env, d, msg, { kind, content, fileId }) {
  const chat = msg.chat.id;
  const pid = await db.addPendingInput(env.DB, { chat_id: chat, message_id: msg.message_id, kind, content, file_id: fileId });
  const items = await db.listSupplementable(env.DB, chat, 5);
  await d.tg.sendMessage(chat, "這段內容要放到哪一則？", { reply_markup: pendingMenu(pid, items) });
}

async function handleMessage(msg, env, d) {
  const chat = msg.chat.id;
  const replied = msg.reply_to_message;
  const boundItem = replied ? await db.findByBotMessage(env.DB, chat, replied.message_id) : null;

  if (msg.photo?.length) {
    const fileId = pickPhoto(msg.photo);
    const caption = (msg.caption || "").trim();
    if (boundItem) return supplement(env, d, boundItem, { text: caption, fileId });
    return showMenu(env, d, msg, { kind: "photo", content: caption, fileId });
  }

  const text = (msg.text || "").trim();
  if (!text) return;
  const cmd = /^\/(\w+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text);
  if (cmd) {
    const name = cmd[1].toLowerCase(), arg = (cmd[2] || "").trim();
    if (name === "start") return void (await d.tg.sendMessage(chat, "把 IG／FB／Threads 貼文用分享丟給我，或直接貼網址，我會整理摘要請你確認標籤與重要度後歸檔到 Notion。\n\n" + HELP));
    if (name === "help") return void (await d.tg.sendMessage(chat, HELP));
    if (name === "pending") {
      const rows = await db.listPending(env.DB, 10);
      if (!rows.length) return void (await d.tg.sendMessage(chat, "目前沒有待確認的項目。"));
      return void (await d.tg.sendMessage(chat, "待確認的項目：\n" + rows.map((r, i) => `${i + 1}. ${itemTitle(r)}（${tpe(r.created_at)}）`).join("\n")));
    }
    if (name === "save") {
      if (!arg) return void (await d.tg.sendMessage(chat, "請在 /save 後面接要存的內容，例如：/save 這是原文…"));
      if (boundItem) return supplement(env, d, boundItem, { text: arg });
      return showMenu(env, d, msg, { kind: "text", content: arg });
    }
    return void (await d.tg.sendMessage(chat, "不認識這個指令。\n\n" + HELP));
  }

  const urls = extractUrls(text);
  if (urls.length) {
    if (urls.length > MAX_LINKS) await d.tg.sendMessage(chat, `一次最多處理 ${MAX_LINKS} 個連結，多出來的 ${urls.length - MAX_LINKS} 個請分開傳。`);
    let rest = text;
    for (const u of urls) rest = rest.replace(u, "");
    rest = rest.trim();
    for (const [i, url] of urls.slice(0, MAX_LINKS).entries()) await processLink(env, d, { chat, messageId: msg.message_id, idx: i, url, ref: rest });
    return;
  }
  if (boundItem) return supplement(env, d, boundItem, { text });
  if (replied?.from?.is_bot) return showMenu(env, d, msg, { kind: "text", content: text });
  await d.tg.sendMessage(chat, HINT);
}

async function archive(env, d, item, chat) {
  const pageId = await d.archive(env, item).then((id) => id, () => null);
  if (!pageId) {
    await d.tg.sendMessage(chat, "寫入 Notion 失敗了（資料還保留在待確認，沒有遺失）。請檢查 Notion 設定後，再按一次標籤或重要度按鈕重試。");
    return;
  }
  await db.update(env.DB, item.id, { status: db.STATUS.DONE, notion_page_id: pageId });
  await d.tg.sendMessage(chat, `✅ 已歸檔到 Notion\n標籤：${item.selected_tag}　重要度：${item.importance}`);
}

async function handleMenuCallback(kind, pid, arg, cb, env, d) {
  const chat = cb.message?.chat?.id, msgId = cb.message?.message_id;
  const pin = await db.getPendingInput(env.DB, Number(pid));
  if (!pin) return void (await d.tg.answerCallback(cb.id, "這個選單已失效"));
  await d.tg.answerCallback(cb.id);
  const done = async () => { await db.deletePendingInput(env.DB, pin.id); await d.tg.editReplyMarkup(chat, msgId, CLEAR).catch(() => {}); };
  if (kind === "sc") { await done(); return void (await d.tg.sendMessage(chat, "已取消。")); }
  if (kind === "sn") {
    await done();
    return newCollectionFromContent(env, d, { chat, messageId: pin.message_id, content: pin.content || "", fileId: pin.file_id });
  }
  const item = await db.getItem(env.DB, Number(arg));
  if (!item) return void (await d.tg.sendMessage(chat, "找不到那一筆收藏。"));
  if (item.status !== db.STATUS.PENDING) return void (await d.tg.sendMessage(chat, item.status === db.STATUS.DONE ? NO_SUPPLEMENT_DONE : "這筆目前不能補內容。"));
  await done();
  await supplement(env, d, item, { text: pin.content || "", fileId: pin.file_id });
}

async function handleCallback(cb, env, d) {
  const [kind, a, b] = (cb.data || "").split(":");
  if (["s", "sn", "sc"].includes(kind)) return handleMenuCallback(kind === "s" ? "s" : kind, a, b, cb, env, d);
  const chat = cb.message?.chat?.id, msgId = cb.message?.message_id;
  const item = await db.getItem(env.DB, Number(a));
  if (!item || !chat) return void (await d.tg.answerCallback(cb.id));
  if (item.status === db.STATUS.DONE) return void (await d.tg.answerCallback(cb.id, "這筆已經歸檔了"));
  if (item.status !== db.STATUS.PENDING) return void (await d.tg.answerCallback(cb.id));
  if (item.bot_message_id !== msgId) return void (await d.tg.answerCallback(cb.id, "這則訊息已更新，請用最新的那則"));

  if (kind === "more") {
    await d.tg.editReplyMarkup(chat, msgId, keyboard(item, TAGS, true));
    return void (await d.tg.answerCallback(cb.id));
  }
  if (kind === "t" && TAGS[Number(b)]) item.selected_tag = TAGS[Number(b)];
  else if (kind === "p" && IMPORTANCE.includes(b)) item.importance = b;
  else return void (await d.tg.answerCallback(cb.id));
  await db.update(env.DB, item.id, { selected_tag: item.selected_tag, importance: item.importance });
  await d.tg.editReplyMarkup(chat, msgId, keyboard(item, TAGS)).catch(() => {});
  await d.tg.answerCallback(cb.id);
  if (item.selected_tag && item.importance) await archive(env, d, item, chat);
}

/** 處理一則 Telegram update。只接受 ALLOWED_TELEGRAM_USER_ID，其餘靜默忽略。 */
export async function handleUpdate(update, env, deps) {
  const from = update.message?.from?.id ?? update.callback_query?.from?.id;
  const allowed = String(env.ALLOWED_TELEGRAM_USER_ID ?? "").trim();
  const kind = update.callback_query ? "callback" : update.message?.photo?.length ? "photo" : update.message ? "message" : "other";
  const match = !!allowed && from != null && String(from).trim() === allowed;
  console.log(JSON.stringify({ ev: "update", kind, hasFrom: from != null, allowedConfigured: !!allowed, match }));
  if (!match) return;
  const d = deps || defaultDeps(env);
  try {
    if (update.callback_query) await handleCallback(update.callback_query, env, d);
    else if (update.message) await handleMessage(update.message, env, d);
  } catch (e) {
    console.error(JSON.stringify({ ev: "handle_error", name: e?.name, msg: String(e?.message || "").slice(0, 120) }));
    const chat = update.message?.chat?.id ?? update.callback_query?.message?.chat?.id;
    if (chat) await d.tg.sendMessage(chat, "處理時發生未預期的錯誤，請稍後再試。").catch(() => {});
  }
}
