import * as db from "./db.js";
import { formatReading, clip, TG_LIMIT, noCmd, safeTitle, metaLine, DCODE, DFROM } from "./telegram.js";
import { LEVEL_MEDIAN } from "./estimate.js";
import { itemTitle, describeNotionError, isUnavailableNotionPage } from "./notion.js";
import { TAGS } from "./gemini.js";
import { COPY, feedbackRead, feedbackRelease, feedbackSnooze, dayDone, dailyOpen, deepOpen } from "./copy.js";

const { buttons: B, msg: M } = COPY;

const LEVELS = ["高", "中", "低"];
export const DAILY_COUNT = 3;
export const DEEP_LIST = 5;
const { EVENT, SOURCE, STATUS, DEPTH } = db;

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
  if (n) row.push({ text: B.notion, url: n });
  if (linkOf(item)) row.push({ text: B.original, url: linkOf(item) });
  return row.length ? { inline_keyboard: [row] } : undefined;
}

const editButton = (item, ctx, text = B.edit) => ({ text, callback_data: `ed:${item.id}:${ctx}` });
/** 「📚 挑課」：只有內容類型為資源清單的項目才有；按下去由 learn.js 處理（lc） */
const pickButton = (item, text = B.pickCourses) => ({ text, callback_data: `lc:${item.id}` });
const pickRow = (item) => (db.isResourceList(item) ? [pickButton(item)] : []);

/** 編輯來源 → 事件 source。d＝每日推播卡、e＝從推播卡展開的獨立編輯卡（同屬每日）、p＝深讀時段、r＝/read */
const EDIT_SOURCE = { d: SOURCE.DAILY, e: SOURCE.DAILY, p: SOURCE.DEEP, r: SOURCE.READ };

const NOTION_EDIT_PROP = { importance: "重要度", tag: "標籤" };

/** 編輯面板暫存的選擇編碼成 3 個字元放在 callback：時長（s／m／l，尚未分類為 x）＋重要度序號＋分類序號（未知為 x），每個項目獨立、不佔 D1 */
const encState = (st) => `${DCODE[st.depth] ?? "x"}${LEVELS.includes(st.importance) ? LEVELS.indexOf(st.importance) : "x"}${TAGS.includes(st.tag) ? TAGS.indexOf(st.tag) : "x"}`;
const stateOfItem = (item) => ({ depth: db.depthOf(item), importance: item.importance, tag: item.selected_tag });
function decState(code) {
  const m = /^([smlqdx])([0-2x])([0-4x])$/.exec(code || "");
  if (!m) return null;
  return { depth: DFROM[m[1]] ?? null, importance: m[2] === "x" ? null : LEVELS[Number(m[2])], tag: m[3] === "x" ? null : TAGS[Number(m[3])] };
}
const LABEL = { importance: (v) => M.editImportance(v), tag: (v) => v, depth: (v) => db.depthLabel(v) };

/** 暫存的選擇與目前存的值不同的項目 */
function diffState(item, st) {
  const cur = stateOfItem(item), out = {};
  for (const k of ["depth", "importance", "tag"]) if (st[k] && st[k] !== cur[k]) out[k] = st[k];
  return out;
}

/** 編輯面板：時長（短讀／中讀／長讀三選一）、重要度、分類（5 類）；選了只是暫存（打 ✅），按「💾 儲存」才一次寫入，「取消」回原卡片 */
export function editKeyboard(item, ctx, st = stateOfItem(item)) {
  const mark = (on, t) => (on ? "✅ " : "") + t;
  const pick = (patch) => `eu:${item.id}:${ctx}:${encState({ ...st, ...patch })}`;
  const rows = [
    db.DEPTHS.map((v) => ({ text: mark(st.depth === v, db.depthLabel(v)), callback_data: pick({ depth: v }) })),
    LEVELS.map((l) => ({ text: mark(st.importance === l, B.importance(l)), callback_data: pick({ importance: l }) })),
  ];
  for (let i = 0; i < TAGS.length; i += 2) rows.push(TAGS.slice(i, i + 2).map((t) => ({ text: mark(st.tag === t, t), callback_data: pick({ tag: t }) })));
  rows.push([{ text: B.save, callback_data: `ev:${item.id}:${ctx}:${encState(st)}` }, { text: B.cancel, callback_data: `ex:${item.id}:${ctx}` }]);
  return { inline_keyboard: rows };
}

/** 編輯面板上方的說明：尚未儲存的變更 */
function editText(item, st) {
  const diff = diffState(item, st);
  const keys = Object.keys(diff);
  const note = keys.length ? M.editPending(keys.map((k) => `${LABEL[k](diff[k])}`).join("、")) : M.editHint;
  return clip(`${formatReading(item)}\n\n${note}`);
}

/**
 * 導讀卡：看完了／放生／下次再說＋連結列。
 * ctx：r 開頭為 /read（保留來源清單，中讀、長讀可設進行中），p 為深讀時段
 */
export function readingKeyboard(item, ctx = "r") {
  const readContext = ctx.startsWith("r") && ctx !== "r" ? `:${ctx}` : "";
  const rows = [[
    { text: B.read, callback_data: `rd:${item.id}:${ctx}` },
    { text: B.release, callback_data: `rr:${item.id}:${ctx}` },
    { text: B.snooze, callback_data: ctx === "p" ? `sd:${item.id}` : `sb:${item.importance}:${item.id}${readContext}` },
  ]];
  if (ctx.startsWith("r")) {
    const row = [];
    if (db.isDeepForm(db.depthOf(item)) && !item.in_progress_at) row.push({ text: B.setInProgress, callback_data: `ip:${item.id}${readContext}` });
    row.push(editButton(item, ctx), ...pickRow(item));
    rows.push(row);
  } else if (ctx === "p") rows.push([editButton(item, ctx), ...pickRow(item)]);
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
        { text: `${i + 1} ${B.read}`, callback_data: `rd:${it.id}:d` },
        { text: `${i + 1} ${B.release}`, callback_data: `rr:${it.id}:d` },
        { text: `${i + 1} ${B.snooze}`, callback_data: `sk:${it.id}` },
      ]),
      // 編輯鈕獨立一列，避免每則一列塞 4 顆按鈕
      items.map((it, i) => editButton(it, "d", B.editN(i + 1))),
      // 資源清單類（例如免費課程目錄）的「📚 挑課」再獨立一列；沒有清單類就不出現
      ...[items.flatMap((it, i) => (db.isResourceList(it) ? [pickButton(it, B.pickCoursesN(i + 1))] : []))].filter((r) => r.length),
    ],
  };
}

const parseArr = (v) => { try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return []; } };

/** 每日推播訊息：最多 3 則，每則標題、分類列、一句話、前 3 條重點、連結；整則不超過 4096 字 */
export function formatPush(items, now = new Date()) {
  const per = Math.floor((TG_LIMIT - 40) / items.length) - 4;
  const blocks = items.map((it, i) => {
    const kp = parseArr(it.key_points).slice(0, 3);
    const lines = [`${i + 1}. ⚡ ${it.title ? noCmd(it.title) : safeTitle(it)}`, `${it.selected_tag || "其他"}｜${it.platform || "其他"}`, metaLine(it)];
    if (it.one_liner || it.summary) lines.push(noCmd(it.one_liner || it.summary));
    if (kp.length) lines.push(...kp.map((p) => `• ${noCmd(p)}`));
    const link = linkOf(it) ? `\n🔗 ${linkOf(it)}` : "";
    return clip(lines.join("\n"), Math.max(per - link.length, 100)) + link;
  });
  return clip(`${dailyOpen(items.length, now)}\n\n` + blocks.join("\n\n"));
}

/** 診斷日誌只記狀態碼 */
export async function safeSync(env, d) {
  if (!d.sync) return;
  try { await d.sync(env); } catch (e) {
    console.error(JSON.stringify({ ev: "sync_error", status: e?.status ?? null }));
  }
}

/** 展開一則導讀卡（不改資料） */
export async function sendReadingCard(env, d, chat, item, ctx = "r", msgId = null) {
  await putList(d, chat, msgId, formatReading(item), readingKeyboard(item, ctx));
}

/** 深讀時段訊息：上次挑的（進行中）在上，下面分「⏱ 中讀」「📖 長讀」兩區候選（各最多 5 則），最後是「📚 學習中」的課（按過「開始學」，最多 5 門，不算進「進行中上限 2」）；每則一顆標題按鈕 */
export function formatDeepSession(inProgress, mid, long, now = new Date(), learning = []) {
  const lines = [deepOpen(now)];
  if (inProgress.length) lines.push("", M.deepInProgressHead, ...inProgress.map((it, i) => `${i + 1}. ${safeTitle(it)}`));
  const section = (head, rows) => {
    if (rows.length) lines.push("", head, ...rows.flatMap((it, i) => [`${i + 1}. ${safeTitle(it)}`, `   ${metaLine(it)}`]));
  };
  section(M.deepMidHead(DEEP_LIST), mid);
  section(M.deepLongHead(DEEP_LIST), long);
  if (learning.length) lines.push("", M.learnDeepHead(db.LEARN_DEEP_MAX), ...learning.map((l, i) => `${i + 1}. ${noCmd(l.name)}${l.summary ? `\n   ${noCmd(l.summary)}` : ""}`));
  lines.push("", M.deepFoot(db.MAX_IN_PROGRESS));
  return clip(lines.join("\n"));
}

export function deepSessionKeyboard(inProgress, mid, long, learning = []) {
  const btn = (it, mark) => [{ text: `${mark}${itemTitle(it)}`.slice(0, 40), callback_data: `dv:${it.id}` }];
  // 學習中的課：點了另外送一則詳情（lv 的 "n"），開始學／學完了／移除都在那則上
  const learn = (l) => [{ text: `📚 ${l.name}`.slice(0, 40), callback_data: `lv:${l.id}:n` }];
  return { inline_keyboard: [...inProgress.map((it) => btn(it, "🚧 ")), ...mid.map((it) => btn(it, "⏱ ")), ...long.map((it) => btn(it, "📖 ")), ...learning.map(learn)] };
}

/** 深讀時段（台灣週二、週四 20:30 與週六 10:00）：同步 → 進行中＋中讀、長讀兩區候選一則訊息；都沒有就不發 */
export async function pushDeepSession(env, d) {
  await safeSync(env, d);
  const [inProgress, mid, long, learning] = await Promise.all([db.listInProgress(env.DB), db.listDeepCandidates(env.DB, DEPTH.MID, DEEP_LIST), db.listDeepCandidates(env.DB, DEPTH.LONG, DEEP_LIST), db.listLearning(env.DB, db.LEARN_DEEP_MAX)]);
  if (!inProgress.length && !mid.length && !long.length && !learning.length) return;
  await d.tg.sendMessage(ownerId(env), formatDeepSession(inProgress, mid, long, new Date(), learning), { reply_markup: deepSessionKeyboard(inProgress, mid, long, learning) });
  await db.markDeepCandidatesShown(env.DB, [...mid, ...long].map((it) => it.id), new Date().toISOString());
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

/** /read：同步後顯示時長與快捷入口 */
export async function handleReadCommand(env, d, chat) {
  await safeSync(env, d);
  await showReadMenu(env, d, chat);
}

async function showReadMenu(env, d, chat, msgId = null) {
  const [short, mid, long, released, unclassified, inProgress] = await Promise.all([...db.DEPTHS.map((l) => db.countUnreadByDepth(env.DB, l)), db.countByStatus(env.DB, STATUS.RELEASED), db.countUnclassified(env.DB), db.countInProgress(env.DB)]);
  const note = unclassified ? `\n${M.readUnclassified(unclassified)}` : "";
  const total = short + mid + long;
  if (!total && !released && !inProgress) return putList(d, chat, msgId, COPY.persona.readEmpty + note);
  const rows = [
    [{ text: B.short(short), callback_data: "rt:s" }, { text: B.mid(mid), callback_data: "rt:m" }, { text: B.long(long), callback_data: "rt:l" }],
    [{ text: B.released(released), callback_data: "rx" }],
  ];
  if (inProgress) rows.unshift([{ text: B.continueReading(inProgress), callback_data: "ri" }]);
  const text = total || inProgress ? COPY.persona.readOpen : `${COPY.persona.readEmpty}\n${M.readOnlyReleased}`;
  await putList(d, chat, msgId, text + note, { inline_keyboard: rows });
}

const readBack = (cb) => [{ text: B.readBack, callback_data: cb }];

async function showInProgress(env, d, chat, msgId) {
  const rows = await db.listInProgress(env.DB);
  const text = rows.length ? [M.readProgressHead, ...rows.map((r, i) => `${i + 1}. ${safeTitle(r)}`)].join("\n") : M.readProgressNone;
  const kb = rows.map((r) => [{ text: itemTitle(r).slice(0, 20), callback_data: `rv:${r.id}:ri` }]);
  await putList(d, chat, msgId, clip(text), { inline_keyboard: [...kb, readBack("rt")] });
}

/** 選定短讀／中讀／長讀後，再選重要度 */
async function showDepthLevels(env, d, chat, depth, msgId) {
  const c = await db.countUnreadByImportance(env.DB, depth);
  const total = LEVELS.reduce((s, l) => s + c[l], 0);
  const label = db.depthLabel(depth);
  const rows = total ? [LEVELS.map((l) => ({ text: B.level(l, c[l]), callback_data: `rl:${DCODE[depth]}:${l}` }))] : [];
  await putList(d, chat, msgId, total ? M.readLevelAsk(label, total) : M.readNoneDepth(label), { inline_keyboard: [...rows, readBack("rt")] });
}

export const PAGE_SIZE = 5;

/** 分頁導覽列（沒有上一頁／下一頁就不顯示該鈕）＋「第 N／M 頁，共 X 則」 */
function pager(page, total, cbOf) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const nav = [];
  if (page > 0) nav.push({ text: B.prev, callback_data: cbOf(page - 1) });
  if (page < pages - 1) nav.push({ text: B.next, callback_data: cbOf(page + 1) });
  return { nav, line: M.pageLine(page + 1, pages, total), pages };
}

/** 送出或（帶 msgId 時）原地更新一則清單訊息 */
async function putList(d, chat, msgId, text, markup) {
  if (msgId) {
    try {
      await d.tg.editText(chat, msgId, text, markup);
      return;
    } catch { /* 編輯失敗時另送一則，保留可操作的按鈕 */ }
  }
  await d.tg.sendMessage(chat, text, markup ? { reply_markup: markup } : undefined);
}

/** 導讀卡來源：r＋時長代碼＋重要度序號＋小數點分隔的頁碼，ri 是進行中清單 */
const listContext = (depth, level, page) => `r${DCODE[depth]}${LEVELS.indexOf(level)}.${page}`;
const parseListContext = (ctx) => /^r([sml])([0-2])\.(\d+)$/.exec(ctx || "");

/** 短讀／中讀／長讀＋重要度的清單：每頁 5 筆，進行中置頂 */
async function showLevel(env, d, chat, depth, level, page = 0, msgId = null) {
  const total = (await db.countUnreadByImportance(env.DB, depth))[level];
  const label = db.depthLabel(depth);
  const back = readBack(`rt:${DCODE[depth]}`);
  if (!total) return putList(d, chat, msgId, M.readLevelNone(label, level), { inline_keyboard: [back] });
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  page = Math.min(Math.max(0, Math.trunc(page)), pages - 1);
  const rows = await db.listUnreadByImportance(env.DB, level, PAGE_SIZE, depth, page * PAGE_SIZE);
  const pg = pager(page, total, (n) => `rp:${DCODE[depth]}:${level}:${n}`);
  const mark = (r) => (r.in_progress_at ? "🚧 " : "");
  const text = clip(`${M.readLevelHead(label, level)}\n` + rows.map((r, i) => `${page * PAGE_SIZE + i + 1}. ${mark(r)}${safeTitle(r)}`).join("\n") + `\n\n${pg.line}`);
  const kb = rows.map((r) => [{ text: `${mark(r)}${itemTitle(r)}`.slice(0, 20), callback_data: `rv:${r.id}:${listContext(depth, level, page)}` }]);
  if (pg.nav.length) kb.push(pg.nav);
  kb.push(back);
  await putList(d, chat, msgId, text, { inline_keyboard: kb });
}

/** 已放生清單：每頁 5 筆（最近放生的在前），點一下救回 */
async function showReleased(env, d, chat, page = 0, msgId = null) {
  const total = await db.countByStatus(env.DB, STATUS.RELEASED);
  const back = readBack("rt");
  if (!total) return putList(d, chat, msgId, M.releasedNone, { inline_keyboard: [back] });
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  page = Math.min(Math.max(0, Math.trunc(page)), pages - 1);
  const rows = await db.listReleased(env.DB, PAGE_SIZE, page * PAGE_SIZE);
  const pg = pager(page, total, (n) => `rq:${n}`);
  const text = clip(`${M.releasedHead}\n` + rows.map((r, i) => `${page * PAGE_SIZE + i + 1}. ${safeTitle(r)}`).join("\n") + `\n\n${pg.line}`);
  const kb = rows.map((r) => [{ text: `↩️ ${itemTitle(r).slice(0, 18)}`, callback_data: `rb:${r.id}` }]);
  if (pg.nav.length) kb.push(pg.nav);
  kb.push(back);
  await putList(d, chat, msgId, text, { inline_keyboard: kb });
}

/** 推播卡上把某則的按鈕列換成結果（其他則的按鈕保留） */
async function markPushRow(d, cb, itemId, label) {
  const kb = cb.message?.reply_markup?.inline_keyboard;
  if (!Array.isArray(kb)) return false;
  const mine = (b) => b?.callback_data === `sk:${itemId}` || b?.callback_data === `rd:${itemId}:d` || b?.callback_data === `rr:${itemId}:d`;
  const idx = kb.findIndex((row) => row.some(mine));
  if (idx < 0) return false;
  const no = String(kb[idx][0]?.text || "").match(/^\d+/)?.[0];
  const next = kb
    .map((row, i) => (i === idx ? [{ text: `${no ? no + " " : ""}${label}`, callback_data: "nop" }] : row.filter((b) => b?.callback_data !== `ed:${itemId}:d` && b?.callback_data !== `lc:${itemId}`)))
    .filter((row) => row.length);
  await d.tg.editReplyMarkup(cb.message.chat.id, cb.message.message_id, { inline_keyboard: next }).catch(() => {});
  // 整張推播卡每則都已「看完」或「放生」（「下次再說」的那列不算）→ 當天收工
  const all = next.length > 0 && next.every((row) => row.length === 1 && row[0].callback_data === "nop" && [B.readDone, B.releaseDone].some((l) => String(row[0].text).endsWith(l)));
  return all ? next.length : 0;
}

const STALE = { [STATUS.READ]: M.stale[STATUS.READ], [STATUS.CANCELLED]: M.stale[STATUS.CANCELLED], [STATUS.RELEASED]: M.stale[STATUS.RELEASED] };

/** 看完了／放生：先改 Notion，若頁面已無法更新則改走 D1。 */
const FINISH = {
  rd: { status: STATUS.READ, event: EVENT.DONE, done: B.readDone, say: feedbackRead, fail: M.finishFail.rd, log: "mark_read_error" },
  rr: { status: STATUS.RELEASED, event: EVENT.RELEASED, done: B.releaseDone, say: feedbackRelease, fail: M.finishFail.rr, log: "release_error" },
};

async function finish(kind, item, src, cb, env, d) {
  const chat = cb.message.chat.id, msgId = cb.message.message_id;
  const f = FINISH[kind];
  // 舊版卡片的 callback 沒帶來源：由是否為該則目前的推播卡判斷
  const fromPush = src ? src === "d" : item.push_message_id === msgId;
  const source = fromPush ? SOURCE.DAILY : src === "p" ? SOURCE.DEEP : SOURCE.READ;
  const fields = { status: f.status, read_at: f.status === STATUS.READ ? new Date().toISOString() : null, in_progress_at: null, push_message_id: null };
  try {
    if (item.notion_page_id) await d.setStatus(env, item.notion_page_id, f.status);
  } catch (e) {
    if (!isUnavailableNotionPage(e)) {
      console.error(JSON.stringify({ ev: f.log, status: e?.status ?? null }));
      await d.tg.answerCallback(cb.id, M.notionNoUpdate);
      return void (await d.tg.sendMessage(chat, f.fail));
    }
    Object.assign(fields, db.CLEAR_NOTION_LINK);
  }
  const result = await db.update(env.DB, item.id, fields, { status: STATUS.DONE });
  if (!result.meta.changes) return void (await d.tg.answerCallback(cb.id));
  await logEvent(env, item.id, f.event, source);
  const line = f.say(); // 放生：不二次確認、不惋惜
  if (fromPush) {
    await d.tg.answerCallback(cb.id, line);
    const allDone = await markPushRow(d, cb, item.id, f.done);
    if (allDone) await d.tg.sendMessage(chat, dayDone(allDone)).catch(() => {}); // 只在最後一則被處理的那次觸發，一張推播卡只會發生一次
    return;
  }
  await d.tg.answerCallback(cb.id);
  await d.tg.editText(chat, msgId, `${line}\n${safeTitle(item)}`).catch(() => {});
  const links = doneButtons({ ...item, ...fields });
  if (links) await d.tg.editReplyMarkup(chat, msgId, links).catch(() => {});
}

/** 救回：已放生 → 已歸檔；頁面已無法更新時只救回 D1。 */
async function revive(item, cb, env, d) {
  const chat = cb.message.chat.id;
  if (item.status !== STATUS.RELEASED) {
    const why = item.status === STATUS.DONE ? M.revivedAlready : STALE[item.status] || M.revivedCant;
    return void (await d.tg.answerCallback(cb.id, why));
  }
  const fields = { status: STATUS.DONE, read_at: null };
  try {
    if (item.notion_page_id) await d.setStatus(env, item.notion_page_id, STATUS.DONE);
  } catch (e) {
    if (!isUnavailableNotionPage(e)) {
      console.error(JSON.stringify({ ev: "revive_error", status: e?.status ?? null }));
      await d.tg.answerCallback(cb.id, M.notionNoUpdate);
      return void (await d.tg.sendMessage(chat, M.reviveFail));
    }
    Object.assign(fields, db.CLEAR_NOTION_LINK);
  }
  const result = await db.update(env.DB, item.id, fields, { status: STATUS.RELEASED });
  if (!result.meta.changes) return void (await d.tg.answerCallback(cb.id));
  await logEvent(env, item.id, EVENT.REVIVED, SOURCE.READ);
  await d.tg.answerCallback(cb.id, M.revivedToast);
  const links = doneButtons({ ...item, ...fields });
  await d.tg.sendMessage(chat, M.revived(safeTitle(item)), links ? { reply_markup: links } : {});
}

/** 時長寫回 Notion「消化方式」：資料庫有該 select 欄位且三級選項齊全才寫；任何失敗只記 log，不影響主流程（D1 為準） */
export async function syncDepthToNotion(env, d, item, depth, supported) {
  if (!item.notion_page_id || !d.setDepth) return;
  const ok = supported ?? (d.depthSupported ? await d.depthSupported(env).catch(() => false) : false);
  if (!ok) return;
  try {
    await d.setDepth(env, item.notion_page_id, depth);
  } catch (e) {
    if (isUnavailableNotionPage(e)) {
      await db.update(env.DB, item.id, db.CLEAR_NOTION_LINK, { notion_page_id: item.notion_page_id });
    } else {
      console.error(JSON.stringify({ ev: "notion_depth_error", status: e?.status ?? null }));
    }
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
  await d.tg.answerCallback(cb.id, M.deepFullToast(db.MAX_IN_PROGRESS));
  await d.tg.sendMessage(chat, `${COPY.persona.deepFull(db.MAX_IN_PROGRESS)}\n${M.deepFullHint}\n` + cur.map((it, i) => `${i + 1}. ${safeTitle(it)}`).join("\n"), {
    reply_markup: { inline_keyboard: cur.map((it) => [{ text: `🚧 ${itemTitle(it)}`.slice(0, 40), callback_data: `dv:${it.id}` }]) },
  });
}

/** dv：深讀時段點標題 → 設進行中、記 picked，展開完整導讀卡 */
async function openDeep(item, cb, env, d, chat) {
  if (!db.isDeepForm(db.depthOf(item))) return void (await d.tg.answerCallback(cb.id, M.quickGone));
  const r = await pickInProgress(env, item, SOURCE.DEEP);
  if (r === "full") return sayFull(env, d, cb, chat);
  await d.tg.answerCallback(cb.id, r === "ok" ? M.progressSet : undefined);
  await sendReadingCard(env, d, chat, await db.getItem(env.DB, item.id), "p");
}

/** ip：/read 展開的深讀導讀卡上「設為進行中」 */
async function markInProgress(item, ctx, cb, env, d, chat, msgId) {
  if (!db.isDeepForm(db.depthOf(item))) return void (await d.tg.answerCallback(cb.id, M.onlyDeepProgress));
  const r = await pickInProgress(env, item, SOURCE.READ);
  if (r === "full") return sayFull(env, d, cb, chat);
  await d.tg.answerCallback(cb.id, r === "ok" ? M.progressSet : M.progressAlready);
  const fresh = await db.getItem(env.DB, item.id);
  await sendReadingCard(env, d, chat, fresh, ctx || "r", msgId);
}

/** sd：深讀時段導讀卡的「下次再說」——保留進行中，只記事件 */
async function snoozeDeep(item, cb, env, d, chat, msgId) {
  await logEvent(env, item.id, EVENT.SNOOZED, SOURCE.DEEP);
  const line = feedbackSnooze();
  await d.tg.answerCallback(cb.id, line);
  await d.tg.editText(chat, msgId, `${line}\n${M.snoozeKeepsProgress}\n${safeTitle(item)}`, doneButtons(item) ?? { inline_keyboard: [] }).catch(() => {});
}

/** ed：打開編輯面板。推播卡（d）有多則，改成另外送一張獨立卡（e）來編輯；其餘原地換成面板 */
async function openEdit(item, ctx, cb, env, d, chat, msgId) {
  await d.tg.answerCallback(cb.id);
  const st = stateOfItem(item);
  if (ctx === "d") return void (await d.tg.sendMessage(chat, editText(item, st), { reply_markup: editKeyboard(item, "e", st) }));
  await d.tg.editText(chat, msgId, editText(item, st), editKeyboard(item, ctx, st)).catch(() => {});
}

/** ex：取消，不改資料，返回原卡片 */
async function closeEdit(item, ctx, cb, env, d, chat, msgId, answered = false) {
  if (!answered) await d.tg.answerCallback(cb.id);
  await d.tg.editText(chat, msgId, formatReading(item), cardKeyboard(item, ctx)).catch(() => {});
}

const cardKeyboard = (item, ctx) => (ctx === "d" ? editKeyboard(item, "e") : readingKeyboard(item, ctx));

/** eu：在面板暫存一項選擇（只重畫面板，不寫入任何資料） */
async function stageEdit(item, ctx, code, cb, env, d, chat, msgId) {
  const st = decState(code);
  if (!st) return void (await d.tg.answerCallback(cb.id));
  await d.tg.answerCallback(cb.id);
  await d.tg.editText(chat, msgId, editText(item, st), editKeyboard(item, ctx, st)).catch(() => {});
}

/**
 * ev：儲存暫存的選擇。只送有變動的屬性；全部沒變 → 提示「沒有變更」回原卡片。
 * 重要度、分類：一次 PATCH Notion。頁面已無法更新時仍儲存到 D1；其他錯誤保留面板供重試。
 * 時長：改 D1，Notion 有「消化方式」欄位且已有 短讀／中讀／長讀 選項才同步。一次儲存只記一筆事件：有改重要度或分類記 edited，只改消化方式記 depth_changed。
 */
async function saveEdit(item, ctx, code, cb, env, d, chat, msgId) {
  const st = decState(code);
  if (!st) return void (await d.tg.answerCallback(cb.id));
  const diff = diffState(item, st);
  if (!Object.keys(diff).length) { await d.tg.answerCallback(cb.id, M.editNoChange); return closeEdit(item, ctx, cb, env, d, chat, msgId, true); }
  const selects = {};
  const fields = {};
  for (const k of ["importance", "tag"]) if (diff[k]) selects[NOTION_EDIT_PROP[k]] = diff[k];
  if (Object.keys(selects).length && item.notion_page_id) {
    try {
      await d.setSelects(env, item.notion_page_id, selects);
    } catch (e) {
      if (!isUnavailableNotionPage(e)) {
        console.error(JSON.stringify({ ev: "edit_error", props: Object.keys(selects), status: e?.status ?? null }));
        await d.tg.answerCallback(cb.id, M.notionNoUpdate);
        return void (await d.tg.sendMessage(chat, M.editFail(e?.status ? `（${describeNotionError(e)}）` : "")));
      }
      Object.assign(fields, db.CLEAR_NOTION_LINK);
    }
  }
  if (diff.importance) Object.assign(fields, { importance: diff.importance, importance_reason: null }); // LLM 的理由是對它自己的建議說的，改了就不再顯示
  if (diff.tag) fields.selected_tag = diff.tag;
  // 手動指定等級：分鐘改為該級中位數，卡片上的數字與等級才對得上
  if (diff.depth) Object.assign(fields, { depth: diff.depth, est_minutes: LEVEL_MEDIAN[diff.depth], depth_rubric: db.DEPTH_RUBRIC, ...(diff.depth === DEPTH.SHORT ? { in_progress_at: null } : {}) });
  await db.update(env.DB, item.id, fields);
  await logEvent(env, item.id, diff.importance || diff.tag ? EVENT.EDITED : EVENT.DEPTH_CHANGED, EDIT_SOURCE[ctx] ?? SOURCE.READ);
  if (diff.depth && fields.notion_page_id !== null) await syncDepthToNotion(env, d, item, diff.depth);
  const fresh = await db.getItem(env.DB, item.id);
  await d.tg.answerCallback(cb.id, M.editSaved);
  await d.tg.editText(chat, msgId, formatReading(fresh), cardKeyboard(fresh, ctx)).catch(() => {});
}

/** 處理 /read 導覽和其他導讀卡按鈕 */
export async function handleReadingCallback(kind, arg, arg2, cb, env, d, arg3) {
  const chat = cb.message?.chat?.id, msgId = cb.message?.message_id;
  if (!chat || kind === "nop") return void (await d.tg.answerCallback(cb.id));
  if (kind === "rx") {
    await d.tg.answerCallback(cb.id);
    return showReleased(env, d, chat, 0, msgId);
  }
  if (kind === "ri") {
    await d.tg.answerCallback(cb.id);
    return showInProgress(env, d, chat, msgId);
  }
  if (kind === "rp") { // rp:<s|m|l>:<重要度>:<頁>：翻頁，原地更新
    if (!DFROM[arg] || !LEVELS.includes(arg2)) return void (await d.tg.answerCallback(cb.id));
    await d.tg.answerCallback(cb.id);
    return showLevel(env, d, chat, DFROM[arg], arg2, Number(arg3) || 0, msgId);
  }
  if (kind === "rq") { // rq:<頁>：已放生清單翻頁
    await d.tg.answerCallback(cb.id);
    return showReleased(env, d, chat, Number(arg) || 0, msgId);
  }
  if (kind === "rt") {
    await d.tg.answerCallback(cb.id);
    if (!arg) return showReadMenu(env, d, chat, msgId);
    if (DFROM[arg]) return showDepthLevels(env, d, chat, DFROM[arg], msgId);
    return;
  }
  if (kind === "rl") {
    // rl:<s|m|l>:<重要度>；舊版卡片是 rl:<q|d>:<重要度> 或 rl:<重要度>（當作短讀）
    const depth = DFROM[arg] ?? DEPTH.SHORT, level = DFROM[arg] ? arg2 : arg;
    if (!LEVELS.includes(level)) return void (await d.tg.answerCallback(cb.id));
    await d.tg.answerCallback(cb.id);
    return showLevel(env, d, chat, depth, level, 0, msgId);
  }
  if (kind === "sb") {
    if (!LEVELS.includes(arg)) return void (await d.tg.answerCallback(cb.id));
    let depth = DEPTH.SHORT;
    if (arg2) {
      const it = await db.getItem(env.DB, Number(arg2));
      if (it) depth = db.depthOf(it) ?? DEPTH.SHORT;
      if (it?.status === STATUS.DONE) await logEvent(env, it.id, EVENT.SNOOZED, SOURCE.READ);
    }
    await d.tg.answerCallback(cb.id, arg2 ? feedbackSnooze() : undefined);
    if (arg3 === "ri") return showInProgress(env, d, chat, msgId);
    const origin = parseListContext(arg3);
    if (origin) return showLevel(env, d, chat, DFROM[origin[1]], LEVELS[Number(origin[2])], Number(origin[3]), msgId);
    return showLevel(env, d, chat, depth, arg, 0, msgId);
  }
  const item = await db.getItem(env.DB, Number(arg));
  if (!item) return void (await d.tg.answerCallback(cb.id, M.notFoundThis));
  if (kind === "rb") return revive(item, cb, env, d);
  if (STALE[item.status]) return void (await d.tg.answerCallback(cb.id, STALE[item.status]));
  if (item.status !== STATUS.DONE) return void (await d.tg.answerCallback(cb.id, M.notReadable));

  if (kind === "rv") {
    await d.tg.answerCallback(cb.id);
    if (arg2 === "ri" || parseListContext(arg2)) return sendReadingCard(env, d, chat, item, arg2, msgId);
    return sendReadingCard(env, d, chat, item);
  }
  if (kind === "rd" || kind === "rr") return finish(kind, item, arg2, cb, env, d);
  if (kind === "dv") return openDeep(item, cb, env, d, chat);
  if (kind === "ip") return markInProgress(item, arg2, cb, env, d, chat, msgId);
  if (kind === "sd") return snoozeDeep(item, cb, env, d, chat, msgId);
  if (kind === "ed") return openEdit(item, arg2, cb, env, d, chat, msgId);
  if (kind === "ex") return closeEdit(item, arg2, cb, env, d, chat, msgId);
  if (kind === "eu") return stageEdit(item, arg2, arg3, cb, env, d, chat, msgId);
  if (kind === "ev") return saveEdit(item, arg2, arg3, cb, env, d, chat, msgId);
  // sk：只在該則目前的推播卡上有效；只更新 last_pushed_at（排到較久沒推過的項目後面），不補推下一則
  if (item.push_message_id !== msgId) return void (await d.tg.answerCallback(cb.id, M.pushExpired));
  await db.update(env.DB, item.id, { last_pushed_at: new Date().toISOString(), push_message_id: null });
  await logEvent(env, item.id, EVENT.SNOOZED, SOURCE.DAILY);
  await d.tg.answerCallback(cb.id, feedbackSnooze());
  await markPushRow(d, cb, item.id, B.snoozeDone);
}
