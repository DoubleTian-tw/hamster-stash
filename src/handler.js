import { extractUrls, normalizeUrl, platformOf, fetchPage } from "./fetcher.js";
import { summarize, classifyDepth, friendlyGeminiError, TAGS } from "./gemini.js";
import { createTelegram, keyboard, pickPhoto, IMPORTANCE, formatSummary, pendingMenu, pendingMenuText, linkOf, linkText, clip } from "./telegram.js";
import { COMMAND_LINE, HELP_LINES } from "./commands.js";
import { archiveToNotion, setNotionStatus, syncFromNotion, itemTitle, notionDepthSupported, setNotionDepth, setNotionSelects, describeNotionError, notionCheck } from "./notion.js";
import { pushDigest } from "./digest.js";
import * as db from "./db.js";
import { doneButtons, handleReadingCallback, handleReadCommand, safeSync, logEvent, syncDepthToNotion } from "./reading.js";
export { notionUrlOf } from "./reading.js";

const defaultDeps = (env) => ({ tg: createTelegram(env), summarize, classifyDepth, fetchPage, archive: archiveToNotion, setStatus: setNotionStatus, sync: (e) => syncFromNotion(e, e.DB), depthSupported: notionDepthSupported, setDepth: setNotionDepth, setSelects: setNotionSelects, notionCheck });

const MAX_LINKS = 3;
export const HINT = `我只收藏連結喔。把貼文分享給我或貼上連結；要補內容或存純文字，請用 /save 內容。\n\n${COMMAND_LINE}`;
export const HELP = `使用說明
• 分享或貼上連結（IG／Threads／FB 皆可，一次最多 3 個）→ 自動整理摘要，點標籤與重要度後歸檔到 Notion
• 內容不完整時：用 /save 內容 貼上原文，或「回覆」那則收藏訊息貼文字／傳截圖
${HELP_LINES}`;
export const START = `把 IG／Threads／FB 貼文丟給我，我幫你整理收藏到 Notion：
① 在 IG／Threads／FB 按「分享」，選我
② 看摘要，點標籤與重要度確認
③ 內容不完整時，貼上原文或傳截圖補全

${COMMAND_LINE}`;
const START_KB = { inline_keyboard: [[{ text: "看全部指令", callback_data: "help" }]] };
const CLEAR = { inline_keyboard: [] };
const MOVED = "已移到下方（請用最新的那張卡）";
const SAFE = { [db.STATUS.DONE]: "這筆已經歸檔了", [db.STATUS.CANCELLED]: "這筆已取消收藏", [db.STATUS.READ]: "這筆已經讀完了", [db.STATUS.RELEASED]: "這筆已經放生了" };
const NO_SUPPLEMENT_DONE = "這筆已經歸檔了，不能再補內容。";
const ARCHIVED_REMOVE = "已歸檔的項目請在 Notion 裡刪除。";

const tpe = (iso) => new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso));

const rmButton = (id) => [{ text: "🗑 不收藏", callback_data: `rm:${id}` }];

/** 呼叫 Gemini 前記一筆 summarize_call（含失敗，用來估免費層用量） */
async function callSummarize(env, d, itemId, content, image) {
  await logEvent(env, itemId, db.EVENT.SUMMARIZE, db.SOURCE.MANUAL);
  return d.summarize(env, content, image);
}

async function present(env, d, item, r) {
  await db.setResult(env.DB, item.id, r);
  const fresh = await db.getItem(env.DB, item.id);
  const sent = await d.tg.sendMessage(item.chat_id, formatSummary(fresh, r), { reply_markup: keyboard(fresh, TAGS) });
  // 舊訊息的按鈕失效（callback 也會比對 bot_message_id）
  if (item.bot_message_id) await d.tg.editText(item.chat_id, item.bot_message_id, MOVED).catch(() => {});
  await db.update(env.DB, item.id, { bot_message_id: sent.message_id });
}

async function failSummary(env, d, item, why) {
  const link = linkOf(item) ? `\n🔗 ${linkOf(item)}` : "";
  const sent = await d.tg.sendMessage(item.chat_id, `${why}\n已先存成「未摘要」，內容沒有遺失。${link}`, { reply_markup: { inline_keyboard: [rmButton(item.id)] } });
  await db.update(env.DB, item.id, { bot_message_id: sent.message_id }).catch(() => {});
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
  if (existing && ![db.STATUS.UNSUMMARIZED, db.STATUS.CANCELLED].includes(existing.status)) {
    return void (await d.tg.sendMessage(chat, `這則已經收藏過了（目前狀態：${existing.status}）。\n🔗 ${linkText(existing)}`));
  } else if (existing) {
    // 先前失敗的「未摘要」或已取消的收藏：重用原紀錄並重置（已取消者重新收藏算一次 saved）
    await db.resetItem(env.DB, existing.id, url);
    item = await db.getItem(env.DB, existing.id);
    if (existing.status === db.STATUS.CANCELLED) await logEvent(env, item.id, db.EVENT.SAVED, db.SOURCE.MANUAL);
  } else {
    item = await db.createItem(env.DB, { chat_id: chat, message_id: messageId, idx, url, original_url: url, url_norm: norm, platform: platformOf(url), raw_text: ref });
    if (item) await logEvent(env, item.id, db.EVENT.SAVED, db.SOURCE.MANUAL);
  }
  if (!item) return; // 重複更新
  const page = await d.fetchPage(url);
  if (!page.ok && !ref) return failSummary(env, d, item, `抓不到這則連結的內容（${page.reason}）。你可以用 /save 貼上原文文字，或傳截圖給我。`);
  const content = composeContent(page, item.platform, ref);
  await db.update(env.DB, item.id, { raw_text: content });
  try {
    await present(env, d, item, await callSummarize(env, d, item.id, content, null));
  } catch (e) {
    await failSummary(env, d, item, friendlyGeminiError(e));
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
  await logEvent(env, item.id, db.EVENT.SAVED, db.SOURCE.MANUAL);
  try {
    const image = fileId ? await d.tg.downloadPhoto(fileId) : null;
    await present(env, d, item, await callSummarize(env, d, item.id, content, image));
  } catch (e) {
    await failSummary(env, d, item, e?.kind || e?.status ? friendlyGeminiError(e) : "下載圖片失敗，請再傳一次。");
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
    const r = await callSummarize(env, d, item.id, combined, image);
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
  await d.tg.sendMessage(chat, pendingMenuText(items), { reply_markup: pendingMenu(pid, items) });
}

async function listBody(title, rows, withTime) {
  return clip(`${title}\n` + rows.map((r, i) => `${i + 1}. ${itemTitle(r)}${withTime ? `（${tpe(r.created_at)}）` : ""}\n   ${linkText(r)}`).join("\n"));
}

async function sendStart(env, d, chat) {
  await d.tg.sendMessage(chat, START, { reply_markup: START_KB });
  // 指令選單：失敗不影響主流程（telegram.js 已記錄狀態碼）
  await Promise.resolve(d.tg.setMyCommands?.()).catch(() => {});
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
    if (name === "start") return sendStart(env, d, chat);
    if (name === "help") return void (await d.tg.sendMessage(chat, HELP));
    if (name === "pending") {
      const rows = await db.listOpen(env.DB, 5);
      if (!rows.length) return void (await d.tg.sendMessage(chat, "目前沒有待確認的項目。"));
      const more = (await db.countOpen(env.DB)) - rows.length;
      const label = (r) => `${itemTitle(r)}${r.status === db.STATUS.UNSUMMARIZED ? "（未摘要）" : ""}`;
      let body = clip("待確認的項目：\n" + rows.map((r, i) => `${i + 1}. ${label(r)}（${tpe(r.created_at)}）\n   ${linkText(r)}`).join("\n"), 4096 - 40);
      if (more > 0) body += `\n還有 ${more} 筆，處理後再查看`;
      const kb = rows.map((r) => [r.status === db.STATUS.UNSUMMARIZED
        ? { text: `重新摘要：${itemTitle(r).slice(0, 14)}`, callback_data: `rs:${r.id}` }
        : { text: itemTitle(r).slice(0, 20), callback_data: `pc:${r.id}` }]);
      return void (await d.tg.sendMessage(chat, body, { reply_markup: { inline_keyboard: kb } }));
    }
    if (name === "read") return handleReadCommand(env, d, chat);
    if (name === "notioncheck") return void (await d.tg.sendMessage(chat, await (d.notionCheck ?? notionCheck)(env))); // 只有 owner 能用，不列在選單
    if (name === "sort") return sortDepth(env, d, chat, /^all$/i.test(arg)); // 只有 owner 能用（handleUpdate 已擋其他人），不列在選單
    if (name === "weekly") { // 與週日 cron 同一個彙整函式，只推訊息（先同步 Notion 狀態）
      await safeSync(env, d);
      return pushDigest(env, d.tg, env.DB, chat);
    }
    if (name === "remove") {
      const rows = await db.listRemovable(env.DB, 10);
      if (!rows.length) return void (await d.tg.sendMessage(chat, "目前沒有待確認的項目。"));
      const kb = rows.map((r) => [{ text: `🗑 ${itemTitle(r).slice(0, 20)}`, callback_data: `rm:${r.id}` }]);
      return void (await d.tg.sendMessage(chat, await listBody("要移除哪一則？", rows, false), { reply_markup: { inline_keyboard: kb } }));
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

/** 一次最多處理幾則、以及開始新一則前最多已用幾毫秒（waitUntil 背景工作約 30 秒上限；沒做完的下次再打一次即可續跑） */
export const SORT_MAX = 12;
export const SORT_BUDGET_MS = 18000;

/**
 * /sort：只判斷 depth 為空的「已歸檔」項目；/sort all：用目前準則重判全部已歸檔項目，但跳過 owner 手動改過的
 * （events 有 depth_changed／edited）。逐則呼叫 Gemini、遵守現有逾時與重試規則；失敗者維持原狀，可重跑。
 */
async function sortDepth(env, d, chat, all) {
  const cmd = all ? "/sort all" : "/sort";
  const { todo, skipped } = await db.listForSort(env.DB, all);
  const skipNote = skipped ? `（另有 ${skipped} 則你手動改過，已跳過）` : "";
  if (!todo.length) return void (await d.tg.sendMessage(chat, `沒有需要${all ? "重判" : "補標"}的項目${all ? "（已歸檔的收藏都已用新準則判過）" : "（已歸檔的收藏都已有消化方式）"}。${skipNote}`));
  const batch = todo.slice(0, SORT_MAX);
  await d.tg.sendMessage(chat, `開始${all ? "重判" : "判斷"} ${batch.length} 則已歸檔收藏的消化方式（共 ${todo.length} 則待處理），請稍候…`);
  const supported = d.depthSupported ? await d.depthSupported(env).catch(() => false) : false;
  const quick = [], deep = [], failed = [];
  const changed = new Map();
  const t0 = Date.now();
  let processed = 0;
  for (const item of batch) {
    if (processed && Date.now() - t0 > SORT_BUDGET_MS) break;
    processed++;
    try {
      await logEvent(env, item.id, db.EVENT.SUMMARIZE, db.SOURCE.MANUAL);
      const { depth } = await d.classifyDepth(env, item);
      const fields = { depth, depth_rubric: db.DEPTH_RUBRIC };
      if (depth === db.DEPTH.QUICK) fields.in_progress_at = null;
      await db.update(env.DB, item.id, fields);
      (depth === db.DEPTH.DEEP ? deep : quick).push(item);
      if (item.depth && item.depth !== depth) changed.set(item.id, item.depth);
      if (item.depth !== depth) await syncDepthToNotion(env, d, item, depth, supported);
    } catch (e) {
      failed.push(item);
      if (e?.status === 429 || e?.status === 402) break; // 額度用完就別再打了
    }
  }
  const left = todo.length - quick.length - deep.length;
  const list = (arr) => arr.map((it, i) => `${i + 1}. ${itemTitle(it)}${changed.has(it.id) ? `（原${changed.get(it.id)}）` : ""}`).join("\n");
  const lines = [`消化方式${all ? "重判" : "補標"}完成：⚡ 快讀 ${quick.length} 則、📖 深讀 ${deep.length} 則${changed.size ? `（其中 ${changed.size} 則和原本不同）` : ""}`];
  if (deep.length) lines.push("", `📖 深讀（${deep.length}）`, list(deep));
  if (quick.length) lines.push("", `⚡ 快讀（${quick.length}）`, list(quick));
  if (failed.length) lines.push("", `判斷失敗 ${failed.length} 則，維持原狀（沒有遺失）。`);
  if (skipNote) lines.push("", skipNote.slice(1, -1));
  lines.push("", left > 0 ? `還剩 ${left} 則，需要再打一次 ${cmd}。` : "全部處理完了，不用再打。");
  lines.push("判斷不準的話，用 /read 展開那則，按「✏️ 編輯」修正。");
  await d.tg.sendMessage(chat, clip(lines.join("\n")));
}

async function archive(env, d, item, chat) {
  // 舊的待確認項目（上線前建立）沒有消化方式：視同快讀，歸檔時一併補上
  if (!db.isDepth(item.depth)) { item.depth = db.DEPTH.QUICK; await db.update(env.DB, item.id, { depth: item.depth }); }
  let archiveErr = null;
  const res = await d.archive(env, item).then((r) => r, (e) => ((archiveErr = e), null));
  if (!res) {
    // 只回狀態碼與 Notion 點名的屬性名稱（不含 secret）
    const why = archiveErr?.status ? `（${describeNotionError(archiveErr)}）` : "";
    console.error(JSON.stringify({ ev: "archive_error", status: archiveErr?.status ?? null, props: archiveErr?.props ?? [] }));
    await d.tg.sendMessage(chat, `寫入 Notion 失敗了${why}（資料還保留在待確認，沒有遺失）。請檢查 Notion 設定後，再按一次標籤或重要度按鈕重試。`);
    return;
  }
  const page = typeof res === "string" ? { id: res, url: null } : res;
  const dropped = page.dropped ?? [];
  const droppedNote = dropped.length ? `\n（Notion 資料庫沒有「${dropped.join("」「")}」欄位，已略過、只存在 Bot 內；要同步請在 Notion 手動新增）` : "";
  const fields = { status: db.STATUS.DONE, notion_page_id: page.id, notion_url: page.url || `https://www.notion.so/${String(page.id).replace(/-/g, "")}` };
  await db.update(env.DB, item.id, fields);
  await logEvent(env, item.id, db.EVENT.ARCHIVED, db.SOURCE.MANUAL);
  await d.tg.sendMessage(chat, `✅ 已歸檔到 Notion\n標籤：${item.selected_tag}　重要度：${item.importance}　消化方式：${db.depthLabel(item.depth)}${droppedNote}`, { reply_markup: doneButtons({ ...item, ...fields }) });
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

/** 不收藏：rm（詢問）→ rmy（確定）／rmn（返回） */
async function handleRemoveCallback(kind, id, cb, env, d) {
  const chat = cb.message?.chat?.id, msgId = cb.message?.message_id;
  const item = await db.getItem(env.DB, Number(id));
  if (!item || !chat) return void (await d.tg.answerCallback(cb.id, "找不到這筆收藏"));
  if ([db.STATUS.DONE, db.STATUS.READ, db.STATUS.RELEASED].includes(item.status)) {
    await d.tg.answerCallback(cb.id);
    const kb = doneButtons(item);
    return void (await d.tg.sendMessage(chat, ARCHIVED_REMOVE, kb ? { reply_markup: { inline_keyboard: [kb.inline_keyboard[0].filter((b) => b.text === "在 Notion 開啟")].filter((r) => r.length) } } : {}));
  }
  if (item.status === db.STATUS.CANCELLED) return void (await d.tg.answerCallback(cb.id, "這筆已經取消收藏了"));
  await d.tg.answerCallback(cb.id);
  if (kind === "rm") {
    return void (await d.tg.sendMessage(chat, `確定不收藏這則？\n${itemTitle(item)}\n🔗 ${linkText(item)}`, { reply_markup: { inline_keyboard: [[{ text: "確定", callback_data: `rmy:${item.id}` }, { text: "返回", callback_data: `rmn:${item.id}` }]] } }));
  }
  if (kind === "rmn") {
    await d.tg.editText(chat, msgId, "好的，已保留。").catch(() => {});
    return;
  }
  // rmy：改狀態、不寫 Notion、原訊息改成「已取消收藏」
  await db.update(env.DB, item.id, { status: db.STATUS.CANCELLED, awaiting_screenshot: 0 });
  await d.tg.editText(chat, msgId, "已取消收藏").catch(() => {});
  if (item.bot_message_id && item.bot_message_id !== msgId) await d.tg.editText(chat, item.bot_message_id, "已取消收藏").catch(() => {});
}

/** /pending 按鈕：pc＝重送確認卡（不呼叫 Gemini）；rs＝未摘要重新摘要（只呼叫一次） */
async function handlePendingCallback(kind, id, cb, env, d) {
  const chat = cb.message?.chat?.id;
  const item = await db.getItem(env.DB, Number(id));
  if (!item || !chat) return void (await d.tg.answerCallback(cb.id, "找不到這筆收藏"));
  if (SAFE[item.status]) return void (await d.tg.answerCallback(cb.id, SAFE[item.status]));
  if (kind === "pc") {
    if (item.status !== db.STATUS.PENDING) return void (await d.tg.answerCallback(cb.id, "這筆還沒有摘要，請按「重新摘要」"));
    await d.tg.answerCallback(cb.id);
    const sent = await d.tg.sendMessage(chat, formatSummary(item, { needsScreenshot: !!item.awaiting_screenshot }), { reply_markup: keyboard(item, TAGS) });
    if (item.bot_message_id) await d.tg.editText(chat, item.bot_message_id, MOVED).catch(() => {});
    return void (await db.update(env.DB, item.id, { bot_message_id: sent.message_id }));
  }
  // rs
  if (item.status !== db.STATUS.UNSUMMARIZED) return void (await d.tg.answerCallback(cb.id, "這筆已經摘要好了，請重新 /pending"));
  await d.tg.answerCallback(cb.id, "重新摘要中…");
  let content = item.raw_text || "";
  if (!content && item.url) {
    const page = await d.fetchPage(item.url);
    content = composeContent(page, item.platform, "");
    if (!content) return void (await d.tg.sendMessage(chat, `抓不到這則連結的內容。請用 /save 貼上原文文字，或傳截圖給我。\n🔗 ${linkText(item)}`, { reply_markup: { inline_keyboard: [rmButton(item.id)] } }));
    await db.update(env.DB, item.id, { raw_text: content });
  }
  try {
    await present(env, d, item, await callSummarize(env, d, item.id, content, null));
  } catch (e) {
    await d.tg.sendMessage(chat, `${friendlyGeminiError(e)}\n這筆仍維持「未摘要」，稍後可再從 /pending 重試。\n🔗 ${linkText(item)}`, { reply_markup: { inline_keyboard: [rmButton(item.id)] } });
  }
}

async function handleCallback(cb, env, d) {
  const [kind, a, b, c] = (cb.data || "").split(":");
  if (kind === "help") {
    await d.tg.answerCallback(cb.id);
    return void (await d.tg.sendMessage(cb.message.chat.id, HELP));
  }
  if (["s", "sn", "sc"].includes(kind)) return handleMenuCallback(kind, a, b, cb, env, d);
  if (["rt", "rl", "rx", "rv", "rd", "rr", "sk", "sb", "sd", "rb", "ip", "dv", "dt", "ed", "eu", "ev", "ex", "rp", "rq", "nop"].includes(kind)) return handleReadingCallback(kind, a, b, cb, env, d, c);
  if (["pc", "rs"].includes(kind)) return handlePendingCallback(kind, a, cb, env, d);
  if (["rm", "rmy", "rmn"].includes(kind)) return handleRemoveCallback(kind, a, cb, env, d);
  const chat = cb.message?.chat?.id, msgId = cb.message?.message_id;
  const item = await db.getItem(env.DB, Number(a));
  if (!item || !chat) return void (await d.tg.answerCallback(cb.id));
  if (item.status === db.STATUS.DONE) return void (await d.tg.answerCallback(cb.id, "這筆已經歸檔了"));
  if (item.status === db.STATUS.CANCELLED) return void (await d.tg.answerCallback(cb.id, "這筆已取消收藏"));
  if (item.status === db.STATUS.READ) return void (await d.tg.answerCallback(cb.id, "這筆已經讀完了"));
  if (item.status === db.STATUS.RELEASED) return void (await d.tg.answerCallback(cb.id, "這筆已經放生了"));
  if (item.status !== db.STATUS.PENDING) return void (await d.tg.answerCallback(cb.id));
  if (item.bot_message_id !== msgId) return void (await d.tg.answerCallback(cb.id, "這則訊息已更新，請用最新的那則"));

  if (kind === "more") {
    await d.tg.editReplyMarkup(chat, msgId, keyboard(item, TAGS, true));
    return void (await d.tg.answerCallback(cb.id));
  }
  if (kind === "dp") {
    // 切換消化方式（不是必按步驟）；不影響已選的標籤與重要度
    const next = db.depthOf(item) === db.DEPTH.DEEP ? db.DEPTH.QUICK : db.DEPTH.DEEP;
    item.depth = next;
    await db.update(env.DB, item.id, { depth: next });
    await logEvent(env, item.id, db.EVENT.DEPTH_CHANGED, db.SOURCE.MANUAL);
    await d.tg.editReplyMarkup(chat, msgId, keyboard(item, TAGS)).catch(() => {});
    return void (await d.tg.answerCallback(cb.id, `已改成${db.depthLabel(next)}`));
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
