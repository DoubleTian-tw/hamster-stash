import * as db from "./db.js";
import { formatReading, clip, TG_LIMIT, noCmd, safeTitle } from "./telegram.js";
import { itemTitle, describeNotionError } from "./notion.js";
import { TAGS } from "./gemini.js";
import { COPY, feedbackRead, feedbackRelease, feedbackSnooze, dayDone, dailyOpen, deepOpen } from "./copy.js";

const { buttons: B, msg: M } = COPY;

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
  if (n) row.push({ text: B.notion, url: n });
  if (linkOf(item)) row.push({ text: B.original, url: linkOf(item) });
  return row.length ? { inline_keyboard: [row] } : undefined;
}

const editButton = (item, ctx, text = B.edit) => ({ text, callback_data: `ed:${item.id}:${ctx}` });

/** 編輯來源 → 事件 source。d＝每日推播卡、e＝從推播卡展開的獨立編輯卡（同屬每日）、p＝深讀時段、r＝/read */
const EDIT_SOURCE = { d: SOURCE.DAILY, e: SOURCE.DAILY, p: SOURCE.DEEP, r: SOURCE.READ };

const NOTION_EDIT_PROP = { importance: "重要度", tag: "標籤" };

/** 編輯面板暫存的選擇編碼成 3 個字元放在 callback：消化方式（q／d）＋重要度序號＋分類序號（未知為 x），每個項目獨立、不佔 D1 */
const encState = (st) => `${st.depth === DEPTH.DEEP ? "d" : "q"}${LEVELS.includes(st.importance) ? LEVELS.indexOf(st.importance) : "x"}${TAGS.includes(st.tag) ? TAGS.indexOf(st.tag) : "x"}`;
const stateOfItem = (item) => ({ depth: db.depthOf(item), importance: item.importance, tag: item.selected_tag });
function decState(code) {
  const m = /^([qd])([0-2x])([0-4x])$/.exec(code || "");
  if (!m) return null;
  return { depth: m[1] === "d" ? DEPTH.DEEP : DEPTH.QUICK, importance: m[2] === "x" ? null : LEVELS[Number(m[2])], tag: m[3] === "x" ? null : TAGS[Number(m[3])] };
}
const LABEL = { importance: (v) => M.editImportance(v), tag: (v) => v, depth: (v) => db.depthLabel(v) };

/** 暫存的選擇與目前存的值不同的項目 */
function diffState(item, st) {
  const cur = stateOfItem(item), out = {};
  for (const k of ["depth", "importance", "tag"]) if (st[k] && st[k] !== cur[k]) out[k] = st[k];
  return out;
}

/** 編輯面板：消化方式、重要度、分類（5 類）；選了只是暫存（打 ✅），按「💾 儲存」才一次寫入，「取消」回原卡片 */
export function editKeyboard(item, ctx, st = stateOfItem(item)) {
  const mark = (on, t) => (on ? "✅ " : "") + t;
  const pick = (patch) => `eu:${item.id}:${ctx}:${encState({ ...st, ...patch })}`;
  const rows = [
    [DEPTH.QUICK, DEPTH.DEEP].map((v) => ({ text: mark(st.depth === v, db.depthLabel(v)), callback_data: pick({ depth: v }) })),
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
 * ctx：r＝/read 展開（下次再說回清單；多一顆切換深度，深讀項目多一顆「設為進行中」）、p＝深讀時段展開（下次再說保留進行中）
 */
export function readingKeyboard(item, ctx = "r") {
  const rows = [[
    { text: B.read, callback_data: `rd:${item.id}:${ctx}` },
    { text: B.release, callback_data: `rr:${item.id}:${ctx}` },
    { text: B.snooze, callback_data: ctx === "p" ? `sd:${item.id}` : `sb:${item.importance}:${item.id}` },
  ]];
  if (ctx === "r") {
    const row = [];
    if (db.depthOf(item) === DEPTH.DEEP && !item.in_progress_at) row.push({ text: B.setInProgress, callback_data: `ip:${item.id}` });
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
        { text: `${i + 1} ${B.read}`, callback_data: `rd:${it.id}:d` },
        { text: `${i + 1} ${B.release}`, callback_data: `rr:${it.id}:d` },
        { text: `${i + 1} ${B.snooze}`, callback_data: `sk:${it.id}` },
      ]),
      // 編輯鈕獨立一列，避免每則一列塞 4 顆按鈕
      items.map((it, i) => editButton(it, "d", B.editN(i + 1))),
    ],
  };
}

const parseArr = (v) => { try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return []; } };

/** 每日推播訊息：最多 3 則，每則標題、分類列、一句話、前 3 條重點、連結；整則不超過 4096 字 */
export function formatPush(items, now = new Date()) {
  const per = Math.floor((TG_LIMIT - 40) / items.length) - 4;
  const blocks = items.map((it, i) => {
    const kp = parseArr(it.key_points).slice(0, 3);
    const lines = [`${i + 1}. ⚡ ${it.title ? noCmd(it.title) : safeTitle(it)}`, `${it.selected_tag || "其他"}｜${it.importance || "—"}｜${it.platform || "其他"}`];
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

/** /read 展開一則導讀卡（不改資料） */
export async function sendReadingCard(env, d, chat, item, ctx = "r") {
  await d.tg.sendMessage(chat, formatReading(item), { reply_markup: readingKeyboard(item, ctx) });
}

/** 深讀時段訊息：上次挑的（進行中）在上，下面是候選；每則一顆標題按鈕 */
export function formatDeepSession(inProgress, candidates, now = new Date()) {
  const lines = [deepOpen(now)];
  if (inProgress.length) lines.push("", M.deepInProgressHead, ...inProgress.map((it, i) => `${i + 1}. ${safeTitle(it)}`));
  if (candidates.length) lines.push("", M.deepCandidatesHead(DEEP_LIST), ...candidates.map((it, i) => `${i + 1}. 【${it.importance || "—"}】${safeTitle(it)}`));
  lines.push("", M.deepFoot(db.MAX_IN_PROGRESS));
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
  if (!quick && !deep && !released) return void (await d.tg.sendMessage(chat, COPY.persona.readEmpty));
  const total = quick + deep;
  await d.tg.sendMessage(chat, total ? COPY.persona.readOpen : `${COPY.persona.readEmpty}\n${M.readOnlyReleased}`, {
    reply_markup: { inline_keyboard: [[{ text: B.quick(quick), callback_data: "rt:q" }, { text: B.deep(deep), callback_data: "rt:d" }], [{ text: B.released(released), callback_data: "rx" }]] },
  });
}

/** 選定快讀或深讀後，再選重要度 */
async function showDepthLevels(env, d, chat, depth) {
  const c = await db.countUnreadByImportance(env.DB, depth);
  const total = LEVELS.reduce((s, l) => s + c[l], 0);
  if (!total) return void (await d.tg.sendMessage(chat, `${COPY.persona.readEmpty}`));
  await d.tg.sendMessage(chat, M.readLevelAsk(db.depthLabel(depth), total), {
    reply_markup: { inline_keyboard: [LEVELS.map((l) => ({ text: B.level(l, c[l]), callback_data: `rl:${DCODE[depth]}:${l}` }))] },
  });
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
  if (msgId) return void (await d.tg.editText(chat, msgId, text, markup).catch(() => {}));
  await d.tg.sendMessage(chat, text, { reply_markup: markup });
}

/** 快讀／深讀＋重要度的清單：每頁 5 筆（收藏最早的在前），翻頁原地更新 */
async function showLevel(env, d, chat, depth, level, page = 0, msgId = null) {
  const total = (await db.countUnreadByImportance(env.DB, depth))[level];
  if (!total) return void (await putList(d, chat, msgId, COPY.persona.readEmpty, { inline_keyboard: [] }));
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  page = Math.min(Math.max(0, page), pages - 1);
  const rows = await db.listUnreadByImportance(env.DB, level, PAGE_SIZE, depth, page * PAGE_SIZE);
  const pg = pager(page, total, (n) => `rp:${DCODE[depth]}:${level}:${n}`);
  const mark = (r) => (r.in_progress_at ? "🚧 " : "");
  const text = clip(`${M.readLevelHead(db.depthLabel(depth), level)}\n` + rows.map((r, i) => `${page * PAGE_SIZE + i + 1}. ${mark(r)}${safeTitle(r)}`).join("\n") + `\n\n${pg.line}`);
  const kb = rows.map((r) => [{ text: itemTitle(r).slice(0, 20), callback_data: `rv:${r.id}` }]);
  if (pg.nav.length) kb.push(pg.nav);
  await putList(d, chat, msgId, text, { inline_keyboard: kb });
}

/** 已放生清單：每頁 5 筆（最近放生的在前），點一下救回 */
async function showReleased(env, d, chat, page = 0, msgId = null) {
  const total = await db.countByStatus(env.DB, STATUS.RELEASED);
  if (!total) return void (await putList(d, chat, msgId, COPY.persona.readEmpty, { inline_keyboard: [] }));
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  page = Math.min(Math.max(0, page), pages - 1);
  const rows = await db.listReleased(env.DB, PAGE_SIZE, page * PAGE_SIZE);
  const pg = pager(page, total, (n) => `rq:${n}`);
  const text = clip(`${M.releasedHead}\n` + rows.map((r, i) => `${page * PAGE_SIZE + i + 1}. ${safeTitle(r)}`).join("\n") + `\n\n${pg.line}`);
  const kb = rows.map((r) => [{ text: `↩️ ${itemTitle(r).slice(0, 18)}`, callback_data: `rb:${r.id}` }]);
  if (pg.nav.length) kb.push(pg.nav);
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
    .map((row, i) => (i === idx ? [{ text: `${no ? no + " " : ""}${label}`, callback_data: "nop" }] : row.filter((b) => b?.callback_data !== `ed:${itemId}:d`)))
    .filter((row) => row.length);
  await d.tg.editReplyMarkup(cb.message.chat.id, cb.message.message_id, { inline_keyboard: next }).catch(() => {});
  // 整張推播卡每則都已「看完」或「放生」（「下次再說」的那列不算）→ 當天收工
  const all = next.length > 0 && next.every((row) => row.length === 1 && row[0].callback_data === "nop" && [B.readDone, B.releaseDone].some((l) => String(row[0].text).endsWith(l)));
  return all ? next.length : 0;
}

const STALE = { [STATUS.READ]: M.stale[STATUS.READ], [STATUS.CANCELLED]: M.stale[STATUS.CANCELLED], [STATUS.RELEASED]: M.stale[STATUS.RELEASED] };

/** 看完了／放生：先改 Notion，成功才改 D1；失敗維持待閱讀並提示重試 */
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
  try {
    if (item.notion_page_id) await d.setStatus(env, item.notion_page_id, f.status);
  } catch (e) {
    console.error(JSON.stringify({ ev: f.log, status: e?.status ?? null }));
    await d.tg.answerCallback(cb.id, M.notionNoUpdate);
    return void (await d.tg.sendMessage(chat, f.fail));
  }
  // 看完或放生：一併清掉深讀「進行中」
  const fields = { status: f.status, read_at: f.status === STATUS.READ ? new Date().toISOString() : null, in_progress_at: null };
  if (item.push_message_id != null) fields.push_message_id = null;
  await db.update(env.DB, item.id, fields);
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
  const links = doneButtons(item);
  if (links) await d.tg.editReplyMarkup(chat, msgId, links).catch(() => {});
}

/** 救回：已放生 → 已歸檔（先改 Notion，成功才改 D1） */
async function revive(item, cb, env, d) {
  const chat = cb.message.chat.id;
  if (item.status !== STATUS.RELEASED) {
    const why = item.status === STATUS.DONE ? M.revivedAlready : STALE[item.status] || M.revivedCant;
    return void (await d.tg.answerCallback(cb.id, why));
  }
  try {
    if (item.notion_page_id) await d.setStatus(env, item.notion_page_id, STATUS.DONE);
  } catch (e) {
    console.error(JSON.stringify({ ev: "revive_error", status: e?.status ?? null }));
    await d.tg.answerCallback(cb.id, M.notionNoUpdate);
    return void (await d.tg.sendMessage(chat, M.reviveFail));
  }
  await db.update(env.DB, item.id, { status: STATUS.DONE, read_at: null });
  await logEvent(env, item.id, EVENT.REVIVED, SOURCE.READ);
  await d.tg.answerCallback(cb.id, M.revivedToast);
  await d.tg.sendMessage(chat, M.revived(safeTitle(item)), doneButtons(item) ? { reply_markup: doneButtons(item) } : {});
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
  await d.tg.answerCallback(cb.id, M.deepFullToast(db.MAX_IN_PROGRESS));
  await d.tg.sendMessage(chat, `${COPY.persona.deepFull(db.MAX_IN_PROGRESS)}\n${M.deepFullHint}\n` + cur.map((it, i) => `${i + 1}. ${safeTitle(it)}`).join("\n"), {
    reply_markup: { inline_keyboard: cur.map((it) => [{ text: `🚧 ${itemTitle(it)}`.slice(0, 40), callback_data: `dv:${it.id}` }]) },
  });
}

/** dv：深讀時段點標題 → 設進行中、記 picked，展開完整導讀卡 */
async function openDeep(item, cb, env, d, chat) {
  if (db.depthOf(item) !== DEPTH.DEEP) return void (await d.tg.answerCallback(cb.id, M.quickGone));
  const r = await pickInProgress(env, item, SOURCE.DEEP);
  if (r === "full") return sayFull(env, d, cb, chat);
  await d.tg.answerCallback(cb.id, r === "ok" ? M.progressSet : undefined);
  await sendReadingCard(env, d, chat, await db.getItem(env.DB, item.id), "p");
}

/** ip：/read 展開的深讀導讀卡上「設為進行中」 */
async function markInProgress(item, cb, env, d, chat, msgId) {
  if (db.depthOf(item) !== DEPTH.DEEP) return void (await d.tg.answerCallback(cb.id, M.onlyDeepProgress));
  const r = await pickInProgress(env, item, SOURCE.READ);
  if (r === "full") return sayFull(env, d, cb, chat);
  await d.tg.answerCallback(cb.id, r === "ok" ? M.progressSet : M.progressAlready);
  const fresh = await db.getItem(env.DB, item.id);
  await d.tg.editText(chat, msgId, formatReading(fresh), readingKeyboard(fresh, "r")).catch(() => {});
}

/** sd：深讀時段導讀卡的「下次再說」——保留進行中，只記事件 */
async function snoozeDeep(item, cb, env, d, chat, msgId) {
  await logEvent(env, item.id, EVENT.SNOOZED, SOURCE.DEEP);
  const line = feedbackSnooze();
  await d.tg.answerCallback(cb.id, line);
  await d.tg.editText(chat, msgId, `${line}\n${M.snoozeKeepsProgress}\n${safeTitle(item)}`, doneButtons(item) ?? { inline_keyboard: [] }).catch(() => {});
}

/** dt：導讀卡切換快讀／深讀；切成快讀會清掉進行中 */
async function toggleDepth(item, ctx, cb, env, d, chat, msgId) {
  const next = db.depthOf(item) === DEPTH.DEEP ? DEPTH.QUICK : DEPTH.DEEP;
  await db.update(env.DB, item.id, { depth: next, ...(next === DEPTH.QUICK ? { in_progress_at: null } : {}) });
  await logEvent(env, item.id, EVENT.DEPTH_CHANGED, ctx === "p" ? SOURCE.DEEP : SOURCE.READ);
  await d.tg.answerCallback(cb.id, M.depthChanged(db.depthLabel(next)));
  const fresh = await db.getItem(env.DB, item.id);
  await d.tg.editText(chat, msgId, formatReading(fresh), readingKeyboard(fresh, ctx === "p" ? "p" : "r")).catch(() => {});
  await syncDepthToNotion(env, d, fresh, next);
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
 * 重要度、分類：一次 PATCH Notion，成功才改 D1；失敗提示重試並保留面板（暫存選擇不動）。
 * 消化方式：改 D1，Notion 有「消化方式」欄位才同步。一次儲存只記一筆事件：有改重要度或分類記 edited，只改消化方式記 depth_changed。
 */
async function saveEdit(item, ctx, code, cb, env, d, chat, msgId) {
  const st = decState(code);
  if (!st) return void (await d.tg.answerCallback(cb.id));
  const diff = diffState(item, st);
  if (!Object.keys(diff).length) { await d.tg.answerCallback(cb.id, M.editNoChange); return closeEdit(item, ctx, cb, env, d, chat, msgId, true); }
  const selects = {};
  for (const k of ["importance", "tag"]) if (diff[k]) selects[NOTION_EDIT_PROP[k]] = diff[k];
  if (Object.keys(selects).length && item.notion_page_id) {
    try {
      await d.setSelects(env, item.notion_page_id, selects);
    } catch (e) {
      console.error(JSON.stringify({ ev: "edit_error", props: Object.keys(selects), status: e?.status ?? null }));
      await d.tg.answerCallback(cb.id, M.notionNoUpdate);
      return void (await d.tg.sendMessage(chat, M.editFail(e?.status ? `（${describeNotionError(e)}）` : "")));
    }
  }
  const fields = {};
  if (diff.importance) fields.importance = diff.importance;
  if (diff.tag) fields.selected_tag = diff.tag;
  if (diff.depth) Object.assign(fields, { depth: diff.depth, depth_rubric: db.DEPTH_RUBRIC, ...(diff.depth === DEPTH.QUICK ? { in_progress_at: null } : {}) });
  await db.update(env.DB, item.id, fields);
  await logEvent(env, item.id, diff.importance || diff.tag ? EVENT.EDITED : EVENT.DEPTH_CHANGED, EDIT_SOURCE[ctx] ?? SOURCE.READ);
  const fresh = await db.getItem(env.DB, item.id);
  await d.tg.answerCallback(cb.id, M.editSaved);
  await d.tg.editText(chat, msgId, formatReading(fresh), cardKeyboard(fresh, ctx)).catch(() => {});
  if (diff.depth) await syncDepthToNotion(env, d, fresh, diff.depth);
}

/** rt／rl／rx／rv／rd／rr／sk／sb／sd／rb／ip／dv／dt／nop 的分流 */
export async function handleReadingCallback(kind, arg, arg2, cb, env, d, arg3) {
  const chat = cb.message?.chat?.id, msgId = cb.message?.message_id;
  if (!chat || kind === "nop") return void (await d.tg.answerCallback(cb.id));
  if (kind === "rx") {
    await d.tg.answerCallback(cb.id);
    return showReleased(env, d, chat);
  }
  if (kind === "rp") { // rp:<q|d>:<重要度>:<頁>：翻頁，原地更新
    if (!DFROM[arg] || !LEVELS.includes(arg2)) return void (await d.tg.answerCallback(cb.id));
    await d.tg.answerCallback(cb.id);
    return showLevel(env, d, chat, DFROM[arg], arg2, Number(arg3) || 0, msgId);
  }
  if (kind === "rq") { // rq:<頁>：已放生清單翻頁
    await d.tg.answerCallback(cb.id);
    return showReleased(env, d, chat, Number(arg) || 0, msgId);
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
    await d.tg.answerCallback(cb.id, arg2 ? feedbackSnooze() : undefined);
    return showLevel(env, d, chat, depth, arg);
  }
  const item = await db.getItem(env.DB, Number(arg));
  if (!item) return void (await d.tg.answerCallback(cb.id, M.notFoundThis));
  if (kind === "rb") return revive(item, cb, env, d);
  if (STALE[item.status]) return void (await d.tg.answerCallback(cb.id, STALE[item.status]));
  if (item.status !== STATUS.DONE) return void (await d.tg.answerCallback(cb.id, M.notReadable));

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
  if (kind === "eu") return stageEdit(item, arg2, arg3, cb, env, d, chat, msgId);
  if (kind === "ev") return saveEdit(item, arg2, arg3, cb, env, d, chat, msgId);
  if (kind === "dt") return toggleDepth(item, arg2, cb, env, d, chat, msgId);
  // sk：只在該則目前的推播卡上有效；只更新 last_pushed_at（排到同級最後），不補推下一則
  if (item.push_message_id !== msgId) return void (await d.tg.answerCallback(cb.id, M.pushExpired));
  await db.update(env.DB, item.id, { last_pushed_at: new Date().toISOString(), push_message_id: null });
  await logEvent(env, item.id, EVENT.SNOOZED, SOURCE.DAILY);
  await d.tg.answerCallback(cb.id, feedbackSnooze());
  await markPushRow(d, cb, item.id, B.snoozeDone);
}
