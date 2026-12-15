import { extractUrls, normalizeUrl, platformOf, postAuthor, fetchPage, WEB_DESCRIPTION_ONLY, WEB_BODY_EXCERPT } from "./fetcher.js";
import { summarize, classifyDepth, extractCourses, friendlyGeminiError, TAGS } from "./gemini.js";
import { createTelegram, keyboard, pickPhoto, IMPORTANCE, DFROM, formatSummary, metaLine, timeText, pendingMenu, pendingMenuText, linkOf, linkText, clip, safeTitle } from "./telegram.js";
import { estimateItem, LEVEL_MEDIAN } from "./estimate.js";
import { COMMAND_LINE, HELP_LINES } from "./commands.js";
import { COPY, confirmOpen, processing } from "./copy.js";
import { setNotionStatus, syncFromNotion, itemTitle, notionDepthSupported, setNotionDepth, setNotionSelects, isUnavailableNotionPage, notionCheck } from "./notion.js";
import { pushDigest } from "./digest.js";
import * as db from "./db.js";
import { handleReadingCallback, handleReadCommand, safeSync, logEvent } from "./reading.js";
import { handleLearnCallback, handleLearnReply, showLearn, LEARN_KINDS } from "./learn.js";
import { archive } from "./archive.js";
export { notionUrlOf } from "./reading.js";

const { buttons: B, msg: M, persona: P } = COPY;

const defaultDeps = (env) => ({ tg: createTelegram(env), summarize, classifyDepth, extractCourses, fetchPage, setStatus: setNotionStatus, sync: (e) => syncFromNotion(e, e.DB), depthSupported: notionDepthSupported, setDepth: setNotionDepth, setSelects: setNotionSelects, notionCheck });

const MAX_LINKS = 3;
export const HINT = M.hint(COMMAND_LINE);
export const HELP = `${P.helpOpen}\n${HELP_LINES}\n\n${M.helpTips}`;
export const START = P.start;
const START_KB = { inline_keyboard: [[{ text: B.allCommands, callback_data: "help" }]] };
const CLEAR = { inline_keyboard: [] };
const MOVED = M.moved;
const SAFE = M.safe;
const NO_SUPPLEMENT_DONE = M.noSupplementDone;

const tpe = (iso) => new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso));

const rmButton = (id) => [{ text: B.noSave, callback_data: `rm:${id}` }];

/** 呼叫 Gemini 前記一筆 summarize_call（含失敗，用來估免費層用量） */
async function callSummarize(env, d, itemId, content, image) {
  await logEvent(env, itemId, db.EVENT.SUMMARIZE, db.SOURCE.MANUAL);
  return d.summarize(env, content, image);
}

/**
 * 開始處理（要抓網頁或呼叫 Gemini）前先回一則「處理中」佔位訊息＋「輸入中…」，回傳佔位訊息的 id。
 * 佔位只是輔助：送不出去就回 null，後面照舊走發新訊息的路徑，不影響收藏本身。
 */
async function startProcessing(d, chat) {
  Promise.resolve(d.tg.sendChatAction?.(chat, "typing")).catch(() => {});
  try { return (await d.tg.sendMessage(chat, processing()))?.message_id ?? null; } catch { return null; }
}

/**
 * 把結果送到佔位訊息上（原地改成確認卡或錯誤文案，聊天室不留「處理中」）。
 * 沒有佔位，或 edit 失敗（太長、訊息被刪等）時，退回發新訊息並刪掉佔位。回傳最後那則訊息（含 message_id）。
 */
async function deliver(d, chat, ph, text, extra = {}) {
  if (ph) {
    try {
      await d.tg.editText(chat, ph, text, extra.reply_markup);
      return { message_id: ph };
    } catch { /* 退回新訊息 */ }
  }
  const sent = await d.tg.sendMessage(chat, text, extra);
  if (ph) await Promise.resolve(d.tg.deleteMessage?.(chat, ph)).catch(() => {});
  return sent;
}

async function present(env, d, item, r, ph, rawText = null) {
  // 時長由程式依「內容類型＋原文字數」換算；原文被截斷時 LLM 會給 level_override。標籤、重要度、時長都預選 LLM 的建議
  const cur = await db.getItem(env.DB, item.id);
  const raw_text = rawText ?? cur?.raw_text ?? item.raw_text ?? "";
  const est = estimateItem({ ...r, raw_text });
  const incomplete = raw_text.startsWith(WEB_DESCRIPTION_ONLY) || raw_text.startsWith(WEB_BODY_EXCERPT);
  if (incomplete) r = { ...r, is_truncated: true };
  if (!(await db.setResult(env.DB, item.id, { ...r, ...est }, rawText))) {
    return void (await deliver(d, item.chat_id, ph, M.noSupplement));
  }
  const fresh = await db.getItem(env.DB, item.id);
  const sent = await deliver(d, item.chat_id, ph, formatSummary(fresh, r, confirmOpen()), { reply_markup: keyboard(fresh, TAGS) });
  await bindConfirmationCard(env, d, fresh, sent.message_id);
}

async function bindConfirmationCard(env, d, item, msgId) {
  if (!(await db.updatePendingCard(env.DB, item.id, item.bot_message_id, { bot_message_id: msgId }))) {
    await d.tg.editReplyMarkup(item.chat_id, msgId, CLEAR).catch(() => {});
    return;
  }
  if (item.bot_message_id && item.bot_message_id !== msgId) {
    await d.tg.editText(item.chat_id, item.bot_message_id, MOVED).catch(() => {});
  }
}

async function failSummary(env, d, item, why, ph) {
  const sent = await deliver(d, item.chat_id, ph, `${why}\n${M.failSummaryTail(linkOf(item))}`, { reply_markup: { inline_keyboard: [rmButton(item.id)] } });
  if (item.bot_message_id && item.bot_message_id !== sent.message_id) await d.tg.editText(item.chat_id, item.bot_message_id, MOVED).catch(() => {});
  await db.update(env.DB, item.id, { bot_message_id: sent.message_id }).catch(() => {});
}

/** 抓取並保存可用的原文與作者。社群貼文的署名不交給 Gemini 當作標題。 */
async function fetchContent(env, d, item, url, ref) {
  const page = await d.fetchPage(url);
  const parts = [];
  if (page?.ok) {
    const publicPage = item.platform === "其他" && platformOf(page.finalUrl) === "其他";
    if (publicPage) {
      if (!page.body && page.description) parts.push(WEB_DESCRIPTION_ONLY.trimEnd());
      if (page.bodyTruncated) parts.push(WEB_BODY_EXCERPT.trimEnd());
      if (page.title) parts.push(`標題：${page.title}`);
    }
    const text = publicPage && page.body ? page.body : page.description;
    if (text) parts.push(text);
  }
  if (ref) parts.push(ref);
  const content = parts.join("\n");
  const author = postAuthor(url, page);
  const fields = {};
  if (content) fields.raw_text = content;
  if (author) fields.author = author;
  if (Object.keys(fields).length) await db.update(env.DB, item.id, fields);
  const failure = page.reason ? `${P.fetchFail}\n${M.fetchReason(page.reason)}` : P.fetchFail;
  return { content, failure };
}

/** 收連結：重複收藏回「已收藏過」（不發佔位）；其餘建立紀錄並回佔位訊息。回傳要接著處理的項目，沒有就 null */
async function prepareLink(env, d, { chat, messageId, idx, url, ref }) {
  const norm = normalizeUrl(url);
  const existing = await db.findByNorm(env.DB, norm);
  let item;
  if (existing && ![db.STATUS.UNSUMMARIZED, db.STATUS.CANCELLED].includes(existing.status)) {
    await d.tg.sendMessage(chat, M.alreadySaved(existing.status, linkText(existing)));
    return null;
  } else if (existing) {
    // 先前失敗的「未摘要」或已取消的收藏：重用原紀錄並重置（已取消者重新收藏算一次 saved）
    await db.resetItem(env.DB, existing.id, url);
    item = await db.getItem(env.DB, existing.id);
    if (existing.status === db.STATUS.CANCELLED) await logEvent(env, item.id, db.EVENT.SAVED, db.SOURCE.MANUAL);
  } else {
    item = await db.createItem(env.DB, { chat_id: chat, message_id: messageId, idx, url, original_url: url, url_norm: norm, platform: platformOf(url), raw_text: ref });
    if (item) await logEvent(env, item.id, db.EVENT.SAVED, db.SOURCE.MANUAL);
  }
  if (!item) return null; // 重複更新
  return { item, url, ref, ph: await startProcessing(d, chat) };
}

async function runLink(env, d, { item, url, ref, ph, fileId }) {
  const { content, failure } = await fetchContent(env, d, item, url, ref);
  if (!content && !fileId) return failSummary(env, d, item, failure, ph);
  let image = null;
  if (fileId) {
    try { image = await d.tg.downloadPhoto(fileId); } catch { return failSummary(env, d, item, M.downloadImageFail, ph); }
  }
  try {
    await present(env, d, item, await callSummarize(env, d, item.id, content, image), ph);
  } catch (e) {
    await failSummary(env, d, item, friendlyGeminiError(e), ph);
  }
}

/** 一次多個連結：每則各自一則佔位（先全部回齊，讓每則都馬上看到處理中），再依序處理、各自換成結果 */
async function processLinks(env, d, { chat, messageId, urls, ref, fileId }) {
  const jobs = [];
  for (const [idx, url] of urls.entries()) {
    const job = await prepareLink(env, d, { chat, messageId, idx, url, ref });
    if (job) jobs.push(job);
  }
  let failure = null;
  for (const job of jobs) {
    try { await runLink(env, d, { ...job, fileId }); } catch (e) {
      // 這則出意外也不能讓後面的連結停在「處理中」：把它的佔位換成錯誤文案，最後再丟出讓外層記錄
      failure ??= e;
      await deliver(d, chat, job.ph, P.glitch).catch(() => {});
    }
  }
  if (failure) throw failure;
}

async function newCollectionFromContent(env, d, { chat, messageId, content, fileId }) {
  const urls = extractUrls(content).slice(0, MAX_LINKS);
  if (urls.length) {
    let rest = content;
    for (const u of urls) rest = rest.replace(u, "");
    return processLinks(env, d, { chat, messageId, urls, ref: rest.trim(), fileId: urls.length === 1 ? fileId : null });
  }
  const item = await db.createItem(env.DB, { chat_id: chat, message_id: messageId, idx: 0, platform: "其他", raw_text: content || null });
  if (!item) return;
  await logEvent(env, item.id, db.EVENT.SAVED, db.SOURCE.MANUAL);
  const ph = await startProcessing(d, chat);
  try {
    const image = fileId ? await d.tg.downloadPhoto(fileId) : null;
    await present(env, d, item, await callSummarize(env, d, item.id, content, image), ph);
  } catch (e) {
    await failSummary(env, d, item, e?.kind || e?.status ? friendlyGeminiError(e) : M.downloadImageFail, ph);
  }
}

/** 把補充內容綁到待確認或未摘要的項目並重算 */
async function supplement(env, d, item, { text, fileId }) {
  if (!db.canSupplement(item)) return void (await d.tg.sendMessage(item.chat_id, item.status === db.STATUS.DONE ? NO_SUPPLEMENT_DONE : M.noSupplement));
  if (db.isArchiving(item)) return void (await d.tg.sendMessage(item.chat_id, M.archiving));
  const combined = [item.raw_text, text && `補充內容：\n${text}`].filter(Boolean).join("\n\n");
  const ph = await startProcessing(d, item.chat_id);
  let image = null;
  if (fileId) {
    try { image = await d.tg.downloadPhoto(fileId); } catch { return void (await deliver(d, item.chat_id, ph, M.downloadPhotoFail)); }
  }
  try {
    const r = await callSummarize(env, d, item.id, combined, image);
    r.needsScreenshot = false; // 已補過，不再追問
    await present(env, d, item, r, ph, combined);
  } catch (e) {
    await deliver(d, item.chat_id, ph, `${friendlyGeminiError(e)}\n${M.supplementKeep}`);
  }
}

async function showMenu(env, d, msg, { kind, content, fileId }) {
  const chat = msg.chat.id;
  const pid = await db.addPendingInput(env.DB, { chat_id: chat, message_id: msg.message_id, kind, content, file_id: fileId });
  const items = await db.listSupplementable(env.DB, chat, 5);
  await d.tg.sendMessage(chat, pendingMenuText(items), { reply_markup: pendingMenu(pid, items) });
}

async function listBody(title, rows, withTime) {
  return clip(`${title}\n` + rows.map((r, i) => `${i + 1}. ${safeTitle(r)}${withTime ? `（${tpe(r.created_at)}）` : ""}\n   ${linkText(r)}`).join("\n"));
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
      if (!rows.length) return void (await d.tg.sendMessage(chat, P.pendingEmpty));
      const more = (await db.countOpen(env.DB)) - rows.length;
      const label = (r) => `${safeTitle(r)}${r.status === db.STATUS.UNSUMMARIZED ? M.unsummarized : ""}`;
      let body = clip(`${P.pendingOpen}\n` + rows.map((r, i) => `${i + 1}. ${label(r)}（${tpe(r.created_at)}）\n   ${linkText(r)}`).join("\n"), 4096 - 40);
      if (more > 0) body += `\n${M.pendingMore(more)}`;
      const kb = rows.map((r) => [r.status === db.STATUS.UNSUMMARIZED
        ? { text: B.resummarize(itemTitle(r).slice(0, 14)), callback_data: `rs:${r.id}` }
        : { text: itemTitle(r).slice(0, 20), callback_data: `pc:${r.id}` }]);
      return void (await d.tg.sendMessage(chat, body, { reply_markup: { inline_keyboard: kb } }));
    }
    if (name === "read") return handleReadCommand(env, d, chat);
    if (name === "learn") return showLearn(env, d, chat);
    if (name === "notioncheck") return void (await d.tg.sendMessage(chat, await (d.notionCheck ?? notionCheck)(env))); // 只有 owner 能用，不列在選單
    if (name === "sort") return sortDepth(env, d, chat, /^all$/i.test(arg)); // 只有 owner 能用（handleUpdate 已擋其他人），不列在選單
    if (name === "weekly") { // 與週日 cron 同一個彙整函式，只推訊息（先同步 Notion 狀態）
      await safeSync(env, d);
      return pushDigest(env, d.tg, env.DB, chat);
    }
    if (name === "remove") {
      const rows = await db.listRemovable(env.DB, 10);
      if (!rows.length) return void (await d.tg.sendMessage(chat, P.pendingEmpty));
      const kb = rows.map((r) => [{ text: `🗑 ${itemTitle(r).slice(0, 20)}`, callback_data: `rm:${r.id}:l` }]);
      return void (await d.tg.sendMessage(chat, await listBody(M.removeWhich, rows, false), { reply_markup: { inline_keyboard: kb } }));
    }
    if (name === "save") {
      if (!arg) return void (await d.tg.sendMessage(chat, M.saveUsage));
      if (boundItem) return supplement(env, d, boundItem, { text: arg });
      return showMenu(env, d, msg, { kind: "text", content: arg });
    }
    return void (await d.tg.sendMessage(chat, `${M.unknownCommand}\n\n${HELP}`));
  }

  // 回覆「/learn 手動新增／編輯」的提示訊息：這則文字是課名、摘要或連結，不是新收藏
  const draft = replied ? await db.findLearnDraftByPrompt(env.DB, chat, replied.message_id) : null;
  if (draft) return handleLearnReply(draft, text, env, d, chat);
  if (boundItem) return supplement(env, d, boundItem, { text });

  const urls = extractUrls(text);
  if (urls.length) {
    if (urls.length > MAX_LINKS) await d.tg.sendMessage(chat, M.tooManyLinks(MAX_LINKS, urls.length - MAX_LINKS));
    let rest = text;
    for (const u of urls) rest = rest.replace(u, "");
    rest = rest.trim();
    return processLinks(env, d, { chat, messageId: msg.message_id, urls: urls.slice(0, MAX_LINKS), ref: rest });
  }
  if (replied?.from?.is_bot) return showMenu(env, d, msg, { kind: "text", content: text });
  await d.tg.sendMessage(chat, HINT);
}

/** 一次最多處理幾則、以及開始新一則前最多已用幾毫秒（waitUntil 背景工作約 30 秒上限；沒做完的下次再打一次即可續跑） */
export const SORT_MAX = 12;
export const SORT_BUDGET_MS = 18000;

/**
 * /sort：只判斷 depth 為空的「已歸檔」項目；/sort all：重判全部尚未分類（舊的快讀／深讀或空值）的已歸檔項目。
 * 逐則呼叫 Gemini 重判內容類型與重要度，時長（分鐘與短讀／中讀／長讀）由程式依類型＋原文字數換算。
 * owner 在編輯面板手改過（events 有 depth_changed／edited）的項目：重要度與理由不動，只補上時長。
 * 重判重要度前，舊值寫入 importance_prev（可還原）。遵守現有逾時與重試規則；失敗者維持原狀，可重跑。
 */
async function sortDepth(env, d, chat, all) {
  const cmd = all ? "/sort all" : "/sort";
  const todo = await db.listForSort(env.DB, all);
  if (!todo.length) return void (await d.tg.sendMessage(chat, M.sortNone(all, "")));
  const batch = todo.slice(0, SORT_MAX);
  await d.tg.sendMessage(chat, M.sortStart(all, batch.length, todo.length));
  const supported = d.depthSupported ? await d.depthSupported(env).catch(() => false) : false;
  const byLevel = Object.fromEntries(db.DEPTHS.map((l) => [l, []]));
  const failed = [], impChange = new Map();
  let manualN = 0, notionFail = 0, done = 0;
  const t0 = Date.now();
  let processed = 0;
  for (const item of batch) {
    if (processed && Date.now() - t0 > SORT_BUDGET_MS) break;
    processed++;
    try {
      await logEvent(env, item.id, db.EVENT.SUMMARIZE, db.SOURCE.MANUAL);
      const j = await d.classifyDepth(env, item);
      const est = estimateItem({ ...j, raw_text: item.raw_text });
      const fields = { depth: est.depth, est_minutes: est.est_minutes, content_type: j.content_type, hands_on_minutes: j.hands_on_minutes, depth_rubric: db.DEPTH_RUBRIC };
      if (est.depth === db.DEPTH.SHORT) fields.in_progress_at = null;
      const selects = {};
      if (item.manual) manualN++;
      else {
        Object.assign(fields, { importance_prev: item.importance ?? null, importance: j.importance, importance_reason: j.importance_reason || null });
        if (item.importance && item.importance !== j.importance) { impChange.set(item.id, [item.importance, j.importance]); selects["重要度"] = j.importance; }
      }
      await db.update(env.DB, item.id, fields);
      byLevel[est.depth].push(item);
      done++;
      // Notion：重要度有變才寫；「消化方式」只在 Notion 已有 短讀／中讀／長讀 三個選項時同步。失敗只記 log 與計數，D1 為準
      if (supported && item.depth !== est.depth) selects["消化方式"] = est.depth;
      if (Object.keys(selects).length && item.notion_page_id && d.setSelects) {
        try { await d.setSelects(env, item.notion_page_id, selects); } catch (e) {
          notionFail++;
          if (isUnavailableNotionPage(e)) {
            await db.update(env.DB, item.id, db.CLEAR_NOTION_LINK, { notion_page_id: item.notion_page_id });
          } else {
            console.error(JSON.stringify({ ev: "sort_notion_error", props: Object.keys(selects), status: e?.status ?? null }));
          }
        }
      }
    } catch (e) {
      failed.push(item);
      if (e?.status === 429 || e?.status === 402) break; // 額度用完就別再打了
    }
  }
  const left = todo.length - done;
  const list = (arr) => arr.map((it, i) => `${i + 1}. ${safeTitle(it)}${impChange.has(it.id) ? M.sortImp(...impChange.get(it.id)) : ""}`).join("\n");
  const lines = [M.sortDone(all, byLevel[db.DEPTH.SHORT].length, byLevel[db.DEPTH.MID].length, byLevel[db.DEPTH.LONG].length, impChange.size)];
  for (const l of [db.DEPTH.LONG, db.DEPTH.MID, db.DEPTH.SHORT]) if (byLevel[l].length) lines.push("", `${db.depthLabel(l)}（${byLevel[l].length}）`, list(byLevel[l]));
  if (failed.length) lines.push("", M.sortFailed(failed.length));
  if (notionFail) lines.push("", M.sortNotionFail(notionFail));
  if (manualN) lines.push("", M.sortManualNote(manualN).slice(1, -1));
  lines.push("", M.sortLeft(left, cmd));
  lines.push(M.sortFix);
  await d.tg.sendMessage(chat, clip(lines.join("\n")));
}

async function handleMenuCallback(kind, pid, arg, cb, env, d) {
  const chat = cb.message?.chat?.id, msgId = cb.message?.message_id;
  const pin = await db.getPendingInput(env.DB, Number(pid));
  if (!pin) return void (await d.tg.answerCallback(cb.id, M.menuExpired));
  await d.tg.answerCallback(cb.id);
  const done = async () => { await db.deletePendingInput(env.DB, pin.id); await d.tg.editReplyMarkup(chat, msgId, CLEAR).catch(() => {}); };
  if (kind === "sc") { await done(); return void (await d.tg.sendMessage(chat, M.menuCancelled)); }
  if (kind === "sn") {
    await done();
    return newCollectionFromContent(env, d, { chat, messageId: pin.message_id, content: pin.content || "", fileId: pin.file_id });
  }
  const item = await db.getItem(env.DB, Number(arg));
  if (!item) return void (await d.tg.sendMessage(chat, M.notFoundItem));
  if (!db.canSupplement(item)) return void (await d.tg.sendMessage(chat, item.status === db.STATUS.DONE ? NO_SUPPLEMENT_DONE : M.noSupplement));
  await done();
  await supplement(env, d, item, { text: pin.content || "", fileId: pin.file_id });
}

/** 不收藏：rm（詢問）→ rmy（確定）／rmn（返回） */
async function handleRemoveCallback(kind, id, origin, cb, env, d) {
  const chat = cb.message?.chat?.id, msgId = cb.message?.message_id;
  const item = await db.getItem(env.DB, Number(id));
  if (!item || !chat) return void (await d.tg.answerCallback(cb.id, M.notFoundThis));
  if (item.status === db.STATUS.DONE) {
    await d.tg.answerCallback(cb.id);
    return void (await d.tg.sendMessage(chat, M.archivedRemove(safeTitle(item)), {
      reply_markup: { inline_keyboard: [[{ text: B.release, callback_data: `rr:${item.id}:r` }]] },
    }));
  }
  if ([db.STATUS.READ, db.STATUS.RELEASED].includes(item.status)) return void (await d.tg.answerCallback(cb.id, SAFE[item.status]));
  if (item.status === db.STATUS.CANCELLED) return void (await d.tg.answerCallback(cb.id, M.alreadyCancelled));
  if (db.isArchiving(item)) return void (await d.tg.answerCallback(cb.id, M.archiving));
  await d.tg.answerCallback(cb.id);
  if (kind === "rm") {
    return void (await d.tg.sendMessage(chat, M.removeAsk(safeTitle(item), linkText(item)), { reply_markup: { inline_keyboard: [[{ text: B.confirm, callback_data: origin ? `rmy:${item.id}:${origin}` : `rmy:${item.id}` }, { text: B.back, callback_data: `rmn:${item.id}` }]] } }));
  }
  if (kind === "rmn") {
    await d.tg.editText(chat, msgId, M.removeKept).catch(() => {});
    return;
  }
  // rmy：改狀態、不寫 Notion、原訊息改成「已取消收藏」
  if (!(await db.cancelOpenItem(env.DB, item.id))) return;
  const bye = origin === "l" ? P.removed : P.cancelled; // /remove 清單來的用「移除」，確認卡的「不收藏」用「取消收藏」
  await d.tg.editText(chat, msgId, bye).catch(() => {});
  if (item.bot_message_id && item.bot_message_id !== msgId) await d.tg.editText(chat, item.bot_message_id, bye).catch(() => {});
}

/** /pending 按鈕：pc＝重送確認卡（不呼叫 Gemini）；rs＝未摘要重新摘要（只呼叫一次） */
async function handlePendingCallback(kind, id, cb, env, d) {
  const chat = cb.message?.chat?.id;
  const item = await db.getItem(env.DB, Number(id));
  if (!item || !chat) return void (await d.tg.answerCallback(cb.id, M.notFoundThis));
  if (SAFE[item.status]) return void (await d.tg.answerCallback(cb.id, SAFE[item.status]));
  if (db.isArchiving(item)) return void (await d.tg.answerCallback(cb.id, M.archiving));
  if (kind === "pc") {
    if (item.status !== db.STATUS.PENDING) return void (await d.tg.answerCallback(cb.id, M.noSummaryYet));
    await d.tg.answerCallback(cb.id);
    const sent = await d.tg.sendMessage(chat, formatSummary(item, { needsScreenshot: !!item.awaiting_screenshot }), { reply_markup: keyboard(item, TAGS) });
    return bindConfirmationCard(env, d, item, sent.message_id);
  }
  // rs
  if (item.status !== db.STATUS.UNSUMMARIZED) return void (await d.tg.answerCallback(cb.id, M.alreadySummarized));
  await d.tg.answerCallback(cb.id, M.resummarizing);
  const ph = await startProcessing(d, chat);
  let content = item.raw_text || "";
  if (!content && item.url) {
    const fetched = await fetchContent(env, d, item, item.url, "");
    if (!fetched.content) return failSummary(env, d, item, fetched.failure, ph);
    content = fetched.content;
  }
  try {
    await present(env, d, item, await callSummarize(env, d, item.id, content, null), ph);
  } catch (e) {
    await failSummary(env, d, item, friendlyGeminiError(e), ph);
  }
}

async function handleCallback(cb, env, d) {
  const [kind, a, b, c] = (cb.data || "").split(":");
  if (kind === "help") {
    await d.tg.answerCallback(cb.id);
    return void (await d.tg.sendMessage(cb.message.chat.id, HELP));
  }
  if (["s", "sn", "sc"].includes(kind)) return handleMenuCallback(kind, a, b, cb, env, d);
  if (["rt", "rl", "rx", "ri", "rv", "rd", "rr", "sk", "sb", "sd", "rb", "ip", "dv", "ed", "eu", "ev", "ex", "rp", "rq", "nop"].includes(kind)) return handleReadingCallback(kind, a, b, cb, env, d, c);
  if (LEARN_KINDS.includes(kind)) return handleLearnCallback(kind, a, b, c, cb, env, d);
  if (["pc", "rs"].includes(kind)) return handlePendingCallback(kind, a, cb, env, d);
  if (["rm", "rmy", "rmn"].includes(kind)) return handleRemoveCallback(kind, a, b, cb, env, d);
  const chat = cb.message?.chat?.id, msgId = cb.message?.message_id;
  const item = await db.getItem(env.DB, Number(a));
  if (!item || !chat) return void (await d.tg.answerCallback(cb.id));
  if (item.status === db.STATUS.DONE) return void (await d.tg.answerCallback(cb.id, SAFE[db.STATUS.DONE]));
  if (item.status === db.STATUS.CANCELLED) return void (await d.tg.answerCallback(cb.id, SAFE[db.STATUS.CANCELLED]));
  if (item.status === db.STATUS.READ) return void (await d.tg.answerCallback(cb.id, SAFE[db.STATUS.READ]));
  if (item.status === db.STATUS.RELEASED) return void (await d.tg.answerCallback(cb.id, SAFE[db.STATUS.RELEASED]));
  if (item.status !== db.STATUS.PENDING) return void (await d.tg.answerCallback(cb.id));
  if (db.isArchiving(item)) return void (await d.tg.answerCallback(cb.id, M.archiving));
  if (item.bot_message_id !== msgId) return void (await d.tg.answerCallback(cb.id, M.cardStale));

  if (kind === "more") {
    await d.tg.editReplyMarkup(chat, msgId, keyboard(item, TAGS, true));
    return void (await d.tg.answerCallback(cb.id));
  }
  // 確認卡上的點選只暫存（寫 D1、重畫卡片），不歸檔；按「✅ 收下」才歸檔
  if (kind === "dp") {
    const depth = DFROM[b];
    if (!depth) return void (await d.tg.answerCallback(cb.id));
    if (db.depthOf(item) !== depth) {
      Object.assign(item, { depth, est_minutes: LEVEL_MEDIAN[depth] }); // 手動指定等級：分鐘改為該級中位數，數字與等級才對得上
      if (!(await db.updatePendingCard(env.DB, item.id, msgId, { depth, est_minutes: item.est_minutes, depth_rubric: db.DEPTH_RUBRIC }))) {
        return void (await d.tg.answerCallback(cb.id, M.cardStale));
      }
      await logEvent(env, item.id, db.EVENT.DEPTH_CHANGED, db.SOURCE.MANUAL);
    }
    await redrawCard(cb, item, d, chat, msgId);
    return void (await d.tg.answerCallback(cb.id, M.depthChanged(db.depthLabel(depth))));
  }
  if (kind === "t" && TAGS[Number(b)]) item.selected_tag = TAGS[Number(b)];
  else if (kind === "p" && IMPORTANCE.includes(b)) {
    if (item.importance !== b) {
      item.importance = b;
      item.importance_reason = null; // LLM 的理由是對它自己的建議說的，改了就不再顯示
      if (!(await db.updatePendingCard(env.DB, item.id, msgId, { importance: b, importance_reason: null }))) {
        return void (await d.tg.answerCallback(cb.id, M.cardStale));
      }
      await logEvent(env, item.id, db.EVENT.EDITED, db.SOURCE.MANUAL); // owner 手改過的重要度，/sort all 不覆蓋
    }
  } else if (kind === "ok") {
    if (!item.selected_tag || !item.importance) return void (await d.tg.answerCallback(cb.id, M.pickFirst));
    await d.tg.answerCallback(cb.id);
    await archive(env, d, item.id, { msgId });
    return;
  } else return void (await d.tg.answerCallback(cb.id));
  if (kind === "t" && !(await db.updatePendingCard(env.DB, item.id, msgId, { selected_tag: item.selected_tag }))) {
    return void (await d.tg.answerCallback(cb.id, M.cardStale));
  }
  await redrawCard(cb, item, d, chat, msgId);
  await d.tg.answerCallback(cb.id);
}

/** 確認卡：重畫按鈕，並把內文中的「時長｜重要度」那行換成最新的（人設開場等其他內容照舊） */
async function redrawCard(cb, item, d, chat, msgId) {
  const kb = keyboard(item, TAGS);
  const lines = String(cb.message?.text ?? "").split("\n");
  const at = lines.lastIndexOf(M.summaryAccept);
  if (at >= 2) {
    lines[at - 2] = metaLine(item);
    await d.tg.editText(chat, msgId, lines.join("\n"), kb).catch(() => {});
  } else await d.tg.editReplyMarkup(chat, msgId, kb).catch(() => {});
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
    if (chat) await d.tg.sendMessage(chat, P.glitch).catch(() => {});
  }
}
