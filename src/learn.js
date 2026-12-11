import * as db from "./db.js";
import { COPY } from "./copy.js";
import { clip, noCmd, safeTitle } from "./telegram.js";
import { friendlyGeminiError } from "./gemini.js";
import { itemTitle } from "./notion.js";
import { logEvent } from "./reading.js";

const { buttons: B, msg: M, persona: P } = COPY;

/** 學習收藏庫（/learn）：資源清單類收藏的「📚 挑課」面板、/learn 清單與單門課的操作。只存在 D1，不同步 Notion。 */

/** 挑課面板每頁幾門（超過就分頁）、/learn 每頁幾筆 */
export const PICK_PAGE = 8;
export const LEARN_PAGE = 5;

const parseArr = (v) => { try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return []; } };
const CLEAR = { inline_keyboard: [] };

/** 暫存的拆課結果（items.courses_json）；壞掉或沒有就是空陣列 */
export const coursesOf = (item) => parseArr(item?.courses_json).filter((c) => c && typeof c.name === "string" && c.name);

/** 組給拆課用的內容：原文＋摘要時整理出的清單（補過截圖的收藏，課名可能只在清單裡）；都沒有就是空字串 */
export function learnSource(item) {
  const raw = String(item.raw_text || "").trim();
  const li = parseArr(item.list_items).map((x) => String(x).trim()).filter(Boolean);
  return [raw, li.length ? `整理過的清單：\n${li.join("\n")}` : ""].filter(Boolean).join("\n\n");
}

// ───────────── 挑課面板（先選再存） ─────────────

/** 勾選狀態用位元遮罩放在 callback：第 i 門（從 0 起）勾了就是第 i 位為 1。每個面板獨立、不佔 D1 */
const bitOn = (mask, i) => ((mask >> i) & 1) === 1;
const countBits = (mask, n) => Array.from({ length: n }, (_, i) => i).filter((i) => bitOn(mask, i)).length;
const parseMask = (v, n) => { const m = Number(v); return Number.isInteger(m) && m >= 0 && m < 2 ** n ? m : 0; };

function pickerText(item, courses, mask, page, savedNames) {
  const pages = Math.max(1, Math.ceil(courses.length / PICK_PAGE));
  const from = page * PICK_PAGE;
  const lines = [P.learnPick, `📌 ${safeTitle(item)}`, ""];
  courses.slice(from, from + PICK_PAGE).forEach((c, k) => {
    lines.push(`${bitOn(mask, from + k) ? "☑" : "☐"} ${from + k + 1}. ${noCmd(c.name)}${savedNames.has(c.name) ? M.learnPickSaved : ""}`);
    if (c.summary) lines.push(`   ${noCmd(c.summary)}`);
  });
  lines.push("", [M.learnPickCount(countBits(mask, courses.length)), pages > 1 ? M.learnPageLine(page + 1, pages, courses.length) : null].filter(Boolean).join("｜"), M.learnPickHint);
  return clip(lines.join("\n"));
}

function pickerKeyboard(item, courses, mask, page) {
  const pages = Math.max(1, Math.ceil(courses.length / PICK_PAGE));
  const from = page * PICK_PAGE;
  const rows = courses.slice(from, from + PICK_PAGE).map((c, k) => [{ text: `${bitOn(mask, from + k) ? "☑" : "☐"} ${from + k + 1}. ${c.name}`.slice(0, 40), callback_data: `lt:${item.id}:${mask ^ (1 << (from + k))}:${page}` }]);
  const nav = [];
  if (page > 0) nav.push({ text: B.prev, callback_data: `lt:${item.id}:${mask}:${page - 1}` });
  if (page < pages - 1) nav.push({ text: B.next, callback_data: `lt:${item.id}:${mask}:${page + 1}` });
  if (nav.length) rows.push(nav);
  rows.push([{ text: B.learnSave(countBits(mask, courses.length)), callback_data: `lk:${item.id}:${mask}` }, { text: B.cancel, callback_data: `lq:${item.id}` }]);
  return { inline_keyboard: rows };
}

async function pickerView(env, item, courses, mask, page) {
  const pages = Math.max(1, Math.ceil(courses.length / PICK_PAGE));
  page = Math.min(Math.max(0, page), pages - 1);
  const saved = await db.learnNamesOf(env.DB, item.id);
  return { text: pickerText(item, courses, mask, page, saved), markup: pickerKeyboard(item, courses, mask, page) };
}

/** lc：按「📚 挑課」。第一次才呼叫 Gemini 拆課，結果存起來；之後直接用。面板另外送一則新訊息（原卡片不動） */
async function openPicker(item, cb, env, d, chat) {
  if (!db.isResourceList(item)) return void (await d.tg.answerCallback(cb.id, M.learnPickNotLearnable));
  await d.tg.answerCallback(cb.id);
  let courses = coursesOf(item);
  if (!courses.length) {
    const src = learnSource(item);
    if (!src) return void (await d.tg.sendMessage(chat, P.learnNoCourses));
    try {
      await logEvent(env, item.id, db.EVENT.SUMMARIZE, db.SOURCE.MANUAL); // 與摘要一樣記一筆呼叫（含失敗），用來估免費層用量
      courses = await d.extractCourses(env, src);
    } catch (e) {
      return void (await d.tg.sendMessage(chat, friendlyGeminiError(e)));
    }
    if (!courses?.length) return void (await d.tg.sendMessage(chat, P.learnNoCourses)); // 拆不出課不暫存，不顯示空清單
    await db.update(env.DB, item.id, { courses_json: JSON.stringify(courses) });
  }
  const v = await pickerView(env, item, courses, 0, 0);
  await d.tg.sendMessage(chat, v.text, { reply_markup: v.markup });
}

/** lt：勾選／取消／翻頁（只重畫面板，不寫入任何資料） */
async function redrawPicker(item, mask, page, cb, env, d, chat, msgId) {
  const courses = coursesOf(item);
  if (!courses.length) return void (await d.tg.answerCallback(cb.id, M.learnPickStale));
  await d.tg.answerCallback(cb.id);
  const v = await pickerView(env, item, courses, parseMask(mask, courses.length), Number(page) || 0);
  await d.tg.editText(chat, msgId, v.text, v.markup).catch(() => {});
}

/** lk：按「存入」才把勾選的課寫進 learn_items；同一篇來源裡同名的略過 */
async function savePicked(item, mask, cb, env, d, chat, msgId) {
  const courses = coursesOf(item);
  if (!courses.length) return void (await d.tg.answerCallback(cb.id, M.learnPickStale));
  const m = parseMask(mask, courses.length);
  const picked = courses.filter((_, i) => bitOn(m, i));
  if (!picked.length) return void (await d.tg.answerCallback(cb.id, M.learnPickNone));
  const { added, skipped } = await db.addLearnItems(env.DB, chat, item.id, picked);
  await d.tg.answerCallback(cb.id);
  await d.tg.editText(chat, msgId, P.learnSaved(added, skipped), { inline_keyboard: [[{ text: B.learnSeeAll, callback_data: "ll:0" }]] }).catch(() => {});
}

// ───────────── /learn 清單與單門課 ─────────────

/** /learn：待學＋學習中，每頁 5 筆（學習中在前）；帶 msgId 時原地更新（翻頁、回清單） */
export async function showLearn(env, d, chat, page = 0, msgId = null) {
  const put = (text, markup) => (msgId ? d.tg.editText(chat, msgId, text, markup).catch(() => {}) : d.tg.sendMessage(chat, text, markup ? { reply_markup: markup } : {}));
  const total = await db.countLearn(env.DB);
  if (!total) return void (await put(P.learnEmpty, CLEAR));
  const pages = Math.max(1, Math.ceil(total / LEARN_PAGE));
  page = Math.min(Math.max(0, page), pages - 1);
  const rows = await db.listLearn(env.DB, LEARN_PAGE, page * LEARN_PAGE);
  const mark = (r) => (r.status === db.LEARN.DOING ? "🚧 " : "");
  const lines = [P.learnOpen];
  rows.forEach((r, i) => {
    lines.push(`${page * LEARN_PAGE + i + 1}. ${mark(r)}${noCmd(r.name)}`);
    if (r.summary) lines.push(`   ${noCmd(r.summary)}`);
  });
  lines.push("", M.learnPageLine(page + 1, pages, total));
  const kb = rows.map((r) => [{ text: `${mark(r)}${r.name}`.slice(0, 30), callback_data: `lv:${r.id}:${page}` }]);
  const nav = [];
  if (page > 0) nav.push({ text: B.learnPrev, callback_data: `ll:${page - 1}` });
  if (page < pages - 1) nav.push({ text: B.learnNext, callback_data: `ll:${page + 1}` });
  if (nav.length) kb.push(nav);
  await put(clip(lines.join("\n")), { inline_keyboard: kb });
}

const sourceLink = (row) => row.src_original || row.src_url || null;

function detailText(row) {
  const lines = [`📚 ${noCmd(row.name)}`];
  if (row.summary) lines.push(noCmd(row.summary));
  lines.push("", M.learnStatus(row.status));
  const hasSource = row.src_title != null || row.src_raw != null || row.src_one != null || sourceLink(row);
  if (hasSource) lines.push(M.learnSource(noCmd(itemTitle({ title: row.src_title, raw_text: row.src_raw, one_liner: row.src_one }))));
  if (sourceLink(row)) lines.push(`🔗 ${sourceLink(row)}`);
  return clip(lines.join("\n"));
}

function detailKeyboard(row, page) {
  const rows = [[
    ...(row.status === db.LEARN.TODO ? [{ text: B.learnStart, callback_data: `la:${row.id}:${page}` }] : []),
    { text: B.learnFinish, callback_data: `ld:${row.id}:${page}` },
  ], [
    { text: B.learnRemove, callback_data: `lr:${row.id}:${page}` },
    { text: B.learnBack, callback_data: `ll:${page}` },
  ]];
  if (sourceLink(row)) rows.push([{ text: B.original, url: sourceLink(row) }]);
  return { inline_keyboard: rows };
}

const gone = (cb, d) => d.tg.answerCallback(cb.id, M.learnGone);
const openRow = (row) => row && row.status !== db.LEARN.DONE;

/** lv：點一門課看詳情。page 是數字＝從 /learn 清單來，原地換成詳情；"n"＝從深讀時段來，另外送一則（回收藏庫鈕從第 1 頁開始） */
async function viewLearn(id, page, cb, env, d, chat, msgId) {
  const row = await db.getLearn(env.DB, id);
  if (!openRow(row)) return void (await gone(cb, d));
  await d.tg.answerCallback(cb.id);
  const p = page === "n" ? 0 : Number(page) || 0;
  if (page === "n") return void (await d.tg.sendMessage(chat, detailText(row), { reply_markup: detailKeyboard(row, p) }));
  await d.tg.editText(chat, msgId, detailText(row), detailKeyboard(row, p)).catch(() => {});
}

/** la：開始學（進深讀時段的「📚 學習中」候選） */
async function startLearn(id, page, cb, env, d, chat, msgId) {
  const row = await db.getLearn(env.DB, id);
  if (!openRow(row)) return void (await gone(cb, d));
  if (row.status === db.LEARN.TODO) await db.setLearnStatus(env.DB, id, db.LEARN.DOING);
  await d.tg.answerCallback(cb.id, row.status === db.LEARN.TODO ? P.learnStarted : undefined);
  const fresh = await db.getLearn(env.DB, id);
  await d.tg.editText(chat, msgId, detailText(fresh), detailKeyboard(fresh, Number(page) || 0)).catch(() => {});
}

const backToList = (page) => ({ inline_keyboard: [[{ text: B.learnSeeAll, callback_data: `ll:${Number(page) || 0}` }]] });

/** ld：學完了（從清單消失） */
async function finishLearn(id, page, cb, env, d, chat, msgId) {
  const row = await db.getLearn(env.DB, id);
  if (!openRow(row)) return void (await gone(cb, d));
  await db.setLearnStatus(env.DB, id, db.LEARN.DONE);
  await d.tg.answerCallback(cb.id);
  await d.tg.editText(chat, msgId, `${P.learnFinished}\n${noCmd(row.name)}`, backToList(page)).catch(() => {});
}

/** lr：移除前先確認；ly：確定移除（刪列）；返回走 lv */
async function askRemove(id, page, cb, env, d, chat, msgId) {
  const row = await db.getLearn(env.DB, id);
  if (!openRow(row)) return void (await gone(cb, d));
  await d.tg.answerCallback(cb.id);
  const p = Number(page) || 0;
  await d.tg.editText(chat, msgId, M.learnRemoveAsk(noCmd(row.name)), { inline_keyboard: [[{ text: B.confirm, callback_data: `ly:${id}:${p}` }, { text: B.back, callback_data: `lv:${id}:${p}` }]] }).catch(() => {});
}

async function removeLearn(id, page, cb, env, d, chat, msgId) {
  const row = await db.getLearn(env.DB, id);
  if (!openRow(row)) return void (await gone(cb, d));
  await db.deleteLearn(env.DB, id);
  await d.tg.answerCallback(cb.id);
  await d.tg.editText(chat, msgId, `${P.learnRemoved}\n${noCmd(row.name)}`, backToList(page)).catch(() => {});
}

/** lc／lt／lk／lq（挑課面板）與 ll／lv／la／ld／lr／ly（/learn）的分流；a、b、c 是 callback 冒號後的三段 */
export async function handleLearnCallback(kind, a, b, c, cb, env, d) {
  const chat = cb.message?.chat?.id, msgId = cb.message?.message_id;
  if (!chat) return void (await d.tg.answerCallback(cb.id));
  if (kind === "ll") { // ll:<頁>
    await d.tg.answerCallback(cb.id);
    return showLearn(env, d, chat, Number(a) || 0, msgId);
  }
  if (["lv", "la", "ld", "lr", "ly"].includes(kind)) { // <kind>:<課 id>:<頁>
    const id = Number(a);
    const fn = { lv: viewLearn, la: startLearn, ld: finishLearn, lr: askRemove, ly: removeLearn }[kind];
    return fn(id, b, cb, env, d, chat, msgId);
  }
  // 挑課面板：<kind>:<收藏 id>[:<遮罩>[:<頁>]]
  const item = await db.getItem(env.DB, Number(a));
  if (!item) return void (await d.tg.answerCallback(cb.id, M.notFoundThis));
  if (kind === "lc") return openPicker(item, cb, env, d, chat);
  if (kind === "lt") return redrawPicker(item, b, c, cb, env, d, chat, msgId);
  if (kind === "lk") return savePicked(item, b, cb, env, d, chat, msgId);
  if (kind === "lq") {
    await d.tg.answerCallback(cb.id);
    return void (await d.tg.editText(chat, msgId, P.learnCancelled, CLEAR).catch(() => {}));
  }
  await d.tg.answerCallback(cb.id);
}

export const LEARN_KINDS = ["lc", "lt", "lk", "lq", "ll", "lv", "la", "ld", "lr", "ly"];
