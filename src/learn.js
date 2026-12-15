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

/** 「✏️ 補一門」：手動新增一門課，存進來時記為這篇文章挑的（來源＝itemId） */
const addOneButton = (itemId) => ({ text: B.learnAddOne, callback_data: `lm:${itemId}` });
const addOneMarkup = (itemId) => ({ inline_keyboard: [[addOneButton(itemId)]] });

function pickerKeyboard(item, courses, mask, page) {
  const pages = Math.max(1, Math.ceil(courses.length / PICK_PAGE));
  const from = page * PICK_PAGE;
  const rows = courses.slice(from, from + PICK_PAGE).map((c, k) => [{ text: `${bitOn(mask, from + k) ? "☑" : "☐"} ${from + k + 1}. ${c.name}`.slice(0, 40), callback_data: `lt:${item.id}:${mask ^ (1 << (from + k))}:${page}` }]);
  const nav = [];
  if (page > 0) nav.push({ text: B.prev, callback_data: `lt:${item.id}:${mask}:${page - 1}` });
  if (page < pages - 1) nav.push({ text: B.next, callback_data: `lt:${item.id}:${mask}:${page + 1}` });
  if (nav.length) rows.push(nav);
  rows.push([{ text: B.learnSave(countBits(mask, courses.length)), callback_data: `lk:${item.id}:${mask}` }, { text: B.cancel, callback_data: `lq:${item.id}` }]);
  rows.push([addOneButton(item.id)]);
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
    if (!src) return void (await d.tg.sendMessage(chat, P.learnNoCourses, { reply_markup: addOneMarkup(item.id) }));
    try {
      await logEvent(env, item.id, db.EVENT.SUMMARIZE, db.SOURCE.MANUAL); // 與摘要一樣記一筆呼叫（含失敗），用來估免費層用量
      courses = await d.extractCourses(env, src);
    } catch (e) {
      return void (await d.tg.sendMessage(chat, friendlyGeminiError(e)));
    }
    if (!courses?.length) return void (await d.tg.sendMessage(chat, P.learnNoCourses, { reply_markup: addOneMarkup(item.id) })); // 拆不出課不暫存，不顯示空清單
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

/** 「➕ 自己加」：手動新增一門課，沒有來源文章 */
const addSelfButton = { text: B.learnAddSelf, callback_data: "lm:0" };

/** /learn：待學＋學習中，每頁 5 筆（學習中在前）；帶 msgId 時原地更新（翻頁、回清單） */
export async function showLearn(env, d, chat, page = 0, msgId = null) {
  const put = (text, markup) => (msgId ? d.tg.editText(chat, msgId, text, markup).catch(() => {}) : d.tg.sendMessage(chat, text, markup ? { reply_markup: markup } : {}));
  const total = await db.countLearn(env.DB);
  if (!total) return void (await put(P.learnEmpty, { inline_keyboard: [[addSelfButton]] }));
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
  kb.push([addSelfButton]);
  await put(clip(lines.join("\n")), { inline_keyboard: kb });
}

const sourceLink = (row) => row.src_original || row.src_url || null;

function detailText(row) {
  const lines = [`📚 ${noCmd(row.name)}`];
  if (row.summary) lines.push(noCmd(row.summary));
  if (row.url) lines.push(M.learnUrl(row.url));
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
    { text: B.learnEdit, callback_data: `le:${row.id}:${page}` },
    { text: B.learnRemove, callback_data: `lr:${row.id}:${page}` },
  ], [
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

// ───────────── 手動新增與編輯 ─────────────

const clean = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
const len = (v) => [...v].length;

/** 使用者回覆的課名／摘要／連結檢查：ok＝可用（value 是整理後的值）；否則 why 是要回給使用者的提示 */
export function checkName(text) {
  const v = clean(text);
  if (!v) return { ok: false, why: M.learnNameEmpty };
  if (/https?:\/\/|www\./i.test(v)) return { ok: false, why: M.learnNameHasUrl };
  if (len(v) > db.LEARN_NAME_MAX) return { ok: false, why: M.learnNameTooLong(db.LEARN_NAME_MAX, len(v)) };
  return { ok: true, value: v };
}
export function checkSummary(text) {
  const v = clean(text);
  if (len(v) > db.LEARN_SUMMARY_MAX) return { ok: false, why: M.learnSummaryTooLong(db.LEARN_SUMMARY_MAX, len(v)) };
  return { ok: true, value: v };
}
/** 課程自己的連結：只收 http／https 的完整網址 */
export function checkUrl(text) {
  const v = String(text ?? "").trim();
  let ok = !!v && !/\s/.test(v) && v.length <= db.LEARN_URL_MAX;
  if (ok) { try { ok = ["http:", "https:"].includes(new URL(v).protocol); } catch { ok = false; } }
  return ok ? { ok: true, value: v } : { ok: false, why: M.learnUrlBad };
}

const FIELDS = {
  n: { key: "name", label: "名稱", check: checkName, ask: P.learnAskNewName, hold: "課名" },
  s: { key: "summary", label: "摘要", check: checkSummary, ask: P.learnAskSummary, hold: "30 字內的摘要" },
  u: { key: "url", label: "連結", check: checkUrl, ask: P.learnAskUrl, hold: "https://…" },
};

function setDraftField(draft, key, value) {
  draft[key] = value;
  draft.dirtyFields = [...new Set([...(draft.dirtyFields ?? []), key])];
}

/** 送一則「請回覆這則訊息」的提示（force_reply），並記下它的 id：之後只有回覆這則才算數 */
async function ask(env, d, chat, draft, field, text) {
  const sent = await d.tg.sendMessage(chat, text, { reply_markup: { force_reply: true, input_field_placeholder: FIELDS[field].hold } });
  Object.assign(draft, { field, prompt: sent?.message_id ?? 0 });
  await db.saveLearnDraft(env.DB, draft);
}

const panelText = (draft) => clip(`${M.learnEditHead}\n\n${M.learnEditBody(noCmd(draft.name), draft.summary ? noCmd(draft.summary) : M.learnNone, draft.url || M.learnNone)}`);
function panelKeyboard(draft) {
  const rows = [[
    { text: B.learnEditName, callback_data: `lf:${draft.id}:n` },
    { text: B.learnEditSummary, callback_data: `lf:${draft.id}:s` },
    { text: B.learnEditUrl, callback_data: `lf:${draft.id}:u` },
  ]];
  const clear = [];
  if (draft.summary) clear.push({ text: B.learnClearSummary, callback_data: `lz:${draft.id}:s` });
  if (draft.url) clear.push({ text: B.learnClearUrl, callback_data: `lz:${draft.id}:u` });
  if (clear.length) rows.push(clear);
  rows.push([{ text: B.save, callback_data: `lw:${draft.id}` }, { text: B.cancel, callback_data: `lx:${draft.id}` }]);
  return { inline_keyboard: rows };
}
const redrawPanel = (d, chat, draft, msgId = draft.panel) => d.tg.editText(chat, msgId, panelText(draft), panelKeyboard(draft)).catch(() => {});

/** 把面板重送到聊天室最下面（使用者剛回覆完，面板不該還留在上面默默改），舊面板刪掉；刪不掉就改成「已移到下方」並收掉按鈕 */
async function repostPanel(env, d, chat, draft) {
  const old = draft.panel;
  const sent = await d.tg.sendMessage(chat, panelText(draft), { reply_markup: panelKeyboard(draft) });
  draft.panel = sent?.message_id ?? old;
  await db.saveLearnDraft(env.DB, draft);
  if (!old || old === draft.panel) return;
  try {
    if (!d.tg.deleteMessage) throw new Error("no delete");
    await d.tg.deleteMessage(chat, old);
  } catch {
    await d.tg.editText(chat, old, M.moved, CLEAR).catch(() => {});
  }
}

/** lm：按「➕ 自己加」（lm:0）或「✏️ 補一門」（lm:<收藏 id>）→ 請使用者回覆課名 */
async function startAdd(srcId, cb, env, d, chat) {
  const src = Number(srcId) || null;
  if (src && !(await db.getItem(env.DB, src))) return void (await d.tg.answerCallback(cb.id, M.notFoundThis));
  await d.tg.answerCallback(cb.id);
  const draft = await db.createLearnDraft(env.DB, chat, { mode: "add", src });
  await ask(env, d, chat, draft, "n", P.learnAskName);
}

/** 手動存好後的確認卡：可以再補摘要、連結（走編輯流程） */
const savedMarkup = (id) => ({ inline_keyboard: [[{ text: B.learnAddSummary, callback_data: `le:${id}:0:s` }, { text: B.learnAddUrl, callback_data: `le:${id}:0:u` }], [{ text: B.learnSeeAll, callback_data: "ll:0" }]] });

/** 取走暫存、寫進 learn_items、送確認卡（msgId 有值＝原地改掉「還是存？」那則） */
async function saveManual(env, d, chat, draft, name, msgId = null) {
  if (!(await db.takeLearnDraft(env.DB, draft.id))) return;
  const id = await db.addLearnManual(env.DB, chat, { source_item_id: draft.src ?? null, name });
  const text = P.learnManualSaved(noCmd(name));
  if (msgId) await d.tg.editText(chat, msgId, text, savedMarkup(id)).catch(() => d.tg.sendMessage(chat, text, { reply_markup: savedMarkup(id) }));
  else await d.tg.sendMessage(chat, text, { reply_markup: savedMarkup(id) });
}

/** 課名收到了：整個收藏庫已有同名的就先問「還是存／取消」，否則直接存 */
async function finishAdd(env, d, chat, draft, name) {
  const dup = await db.findLearnByName(env.DB, name);
  if (!dup) return saveManual(env, d, chat, draft, name);
  Object.assign(draft, { mode: "dup", name, field: null, prompt: 0 });
  await db.saveLearnDraft(env.DB, draft);
  await d.tg.sendMessage(chat, P.learnDupAsk(noCmd(name), dup.status), { reply_markup: { inline_keyboard: [[{ text: B.learnDupSave, callback_data: `lu:${draft.id}` }, { text: B.cancel, callback_data: `lx:${draft.id}` }]] } });
}

/** 使用者回覆了提示訊息（handler 把「回覆的是某則提示」的文字交過來）：檢查通過才收下，不通過就再問一次 */
export async function handleLearnReply(draft, text, env, d, chat) {
  const f = FIELDS[draft.field];
  if (!f) return;
  const r = f.check(text);
  if (!r.ok) return void (await ask(env, d, chat, draft, draft.field, r.why));
  Object.assign(draft, { field: null, prompt: 0 });
  if (draft.mode === "add") return finishAdd(env, d, chat, draft, r.value);
  setDraftField(draft, f.key, r.value);
  await d.tg.sendMessage(chat, P.learnFieldGot(f.label)); // 先回一句，讓使用者知道收到了
  await repostPanel(env, d, chat, draft);
}

/** le：詳情的「✏️ 編輯」（le:<課 id>:<頁>）或存好卡上的「＋摘要／＋連結」（le:<課 id>:0:s／u）→ 原地換成編輯面板 */
async function openEdit(id, page, field, cb, env, d, chat, msgId) {
  const row = await db.getLearn(env.DB, id);
  if (!openRow(row)) return void (await gone(cb, d));
  await d.tg.answerCallback(cb.id);
  const draft = await db.createLearnDraft(env.DB, chat, { mode: "edit", learnId: id, page: Number(page) || 0, panel: msgId, name: row.name, summary: row.summary || "", url: row.url || "", dirtyFields: [] });
  await redrawPanel(d, chat, draft, msgId);
  if (FIELDS[field] && field !== "n") await ask(env, d, chat, draft, field, FIELDS[field].ask);
}

const editDraft = async (pid, cb, env, d) => {
  const draft = await db.getLearnDraft(env.DB, Number(pid));
  if (draft?.mode === "edit") return draft;
  await d.tg.answerCallback(cb.id, M.learnDraftGone);
  return null;
};

/** lf：面板上點「改名稱／摘要／連結」→ 請使用者回覆新的值 */
async function askField(pid, field, cb, env, d, chat) {
  const draft = FIELDS[field] && await editDraft(pid, cb, env, d);
  if (!draft) return;
  await d.tg.answerCallback(cb.id);
  await ask(env, d, chat, draft, field, FIELDS[field].ask);
}

/** lz：清掉摘要或連結（只改暫存，按「儲存」才生效） */
async function clearField(pid, field, cb, env, d, chat, msgId) {
  const draft = ["s", "u"].includes(field) && await editDraft(pid, cb, env, d);
  if (!draft) return;
  await d.tg.answerCallback(cb.id);
  setDraftField(draft, FIELDS[field].key, "");
  await db.saveLearnDraft(env.DB, draft);
  await redrawPanel(d, chat, draft, msgId);
}

/** lw：按「💾 儲存」才把暫存寫進 learn_items，並換回詳情 */
async function saveEdit(pid, cb, env, d, chat, msgId) {
  if (!(await editDraft(pid, cb, env, d))) return;
  const draft = await db.takeLearnDraft(env.DB, Number(pid));
  if (!draft) return void (await d.tg.answerCallback(cb.id, M.learnDraftGone));
  const row = await db.getLearn(env.DB, draft.learnId);
  if (!openRow(row)) return void (await gone(cb, d));
  const fields = {};
  // 舊版草稿沒有修改紀錄，無法從快照分辨哪些欄位曾被編輯。
  for (const { key } of Object.values(FIELDS)) {
    if (draft.dirtyFields?.includes(key) && draft[key] !== (row[key] ?? "")) fields[key] = draft[key];
  }
  const changed = Object.keys(fields).length > 0;
  if (changed) {
    const result = await db.updateLearn(env.DB, row.id, fields);
    if (!result.meta?.changes) return void (await gone(cb, d));
  }
  const fresh = await db.getLearn(env.DB, row.id);
  if (!openRow(fresh)) return void (await gone(cb, d));
  await d.tg.answerCallback(cb.id, changed ? M.editSaved : M.editNoChange);
  await d.tg.editText(chat, msgId, detailText(fresh), detailKeyboard(fresh, draft.page)).catch(() => {});
}

/** lx：取消。編輯面板→丟掉暫存、換回詳情（資料不動）；「還是存？」→ 不存 */
async function cancelDraft(pid, cb, env, d, chat, msgId) {
  const draft = await db.takeLearnDraft(env.DB, Number(pid));
  if (!draft) return void (await d.tg.answerCallback(cb.id, M.learnDraftGone));
  await d.tg.answerCallback(cb.id);
  if (draft.mode === "dup") return void (await d.tg.editText(chat, msgId, P.learnManualCancelled, CLEAR).catch(() => {}));
  const row = await db.getLearn(env.DB, draft.learnId);
  if (!openRow(row)) return void (await d.tg.editText(chat, msgId, M.learnGone, CLEAR).catch(() => {}));
  await d.tg.editText(chat, msgId, detailText(row), detailKeyboard(row, draft.page)).catch(() => {});
}

/** lu：「還是存」同名的課 */
async function saveDup(pid, cb, env, d, chat, msgId) {
  const draft = await db.getLearnDraft(env.DB, Number(pid));
  if (draft?.mode !== "dup") return void (await d.tg.answerCallback(cb.id, M.learnDraftGone));
  await d.tg.answerCallback(cb.id);
  await saveManual(env, d, chat, draft, draft.name, msgId);
}

/** lc／lt／lk／lq／lm（挑課面板與手動新增）與 ll／lv／la／ld／lr／ly／le／lf／lz／lw／lx／lu（/learn）的分流；a、b、c 是 callback 冒號後的三段 */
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
  if (kind === "lm") return startAdd(a, cb, env, d, chat); // lm:<收藏 id；0＝沒有來源>
  if (kind === "le") return openEdit(Number(a), b, c, cb, env, d, chat, msgId); // le:<課 id>:<頁>[:<s|u>]
  // 編輯面板與「還是存？」：<kind>:<暫存 id>[:<欄位>]
  if (kind === "lf") return askField(a, b, cb, env, d, chat);
  if (kind === "lz") return clearField(a, b, cb, env, d, chat, msgId);
  if (kind === "lw") return saveEdit(a, cb, env, d, chat, msgId);
  if (kind === "lx") return cancelDraft(a, cb, env, d, chat, msgId);
  if (kind === "lu") return saveDup(a, cb, env, d, chat, msgId);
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

export const LEARN_KINDS = ["lc", "lt", "lk", "lq", "lm", "ll", "lv", "la", "ld", "lr", "ly", "le", "lf", "lz", "lw", "lx", "lu"];
