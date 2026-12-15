import { MENU_COMMANDS } from "./commands.js";
import { STATUS, DEPTHS, depthOf, depthLabel } from "./db.js";
import { COPY } from "./copy.js";
import { postAuthor } from "./fetcher.js";
import { itemTitle } from "./notion.js";

const { buttons: B, msg: M } = COPY;

export const TG_LIMIT = 4096;

export function clip(s, n = TG_LIMIT) {
  s = String(s ?? "");
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}

/**
 * 收藏內容（標題、一句話、重點、清單、注意事項）送出 Telegram 前，把「/指令」樣式的半形斜線換成全形「／」，
 * 避免被 Telegram 自動轉成可點的藍色指令。斜線後接英文字母、且前面不是英數字、冒號、斜線、點才轉換
 * （網址、and/or、1/2 不動）。只用在送出時；D1 與 Notion 存原文。Bot 自己的 /help、/start 等文案不要用。
 */
export const noCmd = (s) => String(s ?? "").replace(/(https?:\/\/\S+)|(?<![A-Za-z0-9:/.])\/(?=[A-Za-z])/g, (m, url) => url || "／");
/** 收藏的標題（含後備）送 Telegram 用 */
export const safeTitle = (item) => noCmd(itemTitle(item));

export function createTelegram(env) {
  // TELEGRAM_API_BASE 僅供本機 wrangler dev 指向假 Telegram 伺服器走流程；正式環境不設定
  const api = env.TELEGRAM_API_BASE || "https://api.telegram.org";
  const base = `${api}/bot${env.TELEGRAM_BOT_TOKEN}`;
  async function call(method, body) {
    const res = await fetch(`${base}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await res.json().catch(() => ({}));
    console.log(JSON.stringify({ ev: "tg_call", method, http: res.status, ok: res.ok && j.ok !== false, error_code: j.error_code, description: j.description ? String(j.description).slice(0, 120) : undefined }));
    if (!res.ok || j.ok === false) throw new Error(`telegram ${method} ${res.status}`);
    return j.result;
  }
  return {
    sendMessage: (chat_id, text, extra = {}) => call("sendMessage", { chat_id, text: clip(text), link_preview_options: { is_disabled: true }, ...extra }),
    editText: (chat_id, message_id, text, reply_markup = { inline_keyboard: [] }) => call("editMessageText", { chat_id, message_id, text: clip(text), link_preview_options: { is_disabled: true }, reply_markup }),
    // 「輸入中…」約 5 秒；只當輔助，呼叫端不等也不在意失敗
    sendChatAction: (chat_id, action = "typing") => call("sendChatAction", { chat_id, action }),
    deleteMessage: (chat_id, message_id) => call("deleteMessage", { chat_id, message_id }),
    setMyCommands: () => call("setMyCommands", { commands: MENU_COMMANDS, scope: { type: "default" } }),
    editReplyMarkup: (chat_id, message_id, reply_markup) => call("editMessageReplyMarkup", { chat_id, message_id, reply_markup }),
    answerCallback: (id, text) => call("answerCallbackQuery", { callback_query_id: id, text }),
    async downloadPhoto(file_id) {
      const f = await call("getFile", { file_id });
      const res = await fetch(`${api}/file/bot${env.TELEGRAM_BOT_TOKEN}/${f.file_path}`);
      if (!res.ok) throw new Error("telegram file " + res.status);
      const buf = new Uint8Array(await res.arrayBuffer());
      let bin = "";
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      return { base64: btoa(bin), mimeType: /\.png$/i.test(f.file_path) ? "image/png" : "image/jpeg" };
    },
  };
}

/** 從 Telegram photo 陣列挑不超過 1280px 的最大版本；都超過就取最小。 */
export function pickPhoto(photos) {
  const sorted = [...photos].sort((a, b) => Math.max(a.width, a.height) - Math.max(b.width, b.height));
  const ok = sorted.filter((p) => Math.max(p.width, p.height) <= 1280);
  return (ok.length ? ok[ok.length - 1] : sorted[0]).file_id;
}

export { COMMAND_LINE } from "./commands.js";

export const IMPORTANCE = ["高", "中", "低"];
/** callback 內的時長代碼（確認卡 dp、編輯面板、/read） */
export const DCODE = { 短讀: "s", 中讀: "m", 長讀: "l" };
/** 代碼 → 時長；q／d 是舊版（快讀／深讀）卡片留下的 callback，分別當作短讀、長讀 */
export const DFROM = { s: "短讀", m: "中讀", l: "長讀", q: "短讀", d: "長讀" };

/** 「⏱ 約 N 分鐘・⚡短讀」；舊資料沒有分鐘數時只列等級，尚未分類則提示 */
export function timeText(item) {
  const d = depthOf(item);
  return d ? (item.est_minutes ? M.metaTime(item.est_minutes, depthLabel(d)) : M.metaLevel(depthLabel(d))) : M.metaUnclassified;
}

/** 「⏱ 約 N 分鐘・⚡短讀｜重要度：高（理由）」一行：確認卡、每日推播、導讀卡共用；缺的部分略過 */
export function metaLine(item) {
  const time = timeText(item);
  const imp = item.importance ? (item.importance_reason ? M.metaImportanceWhy(item.importance, noCmd(item.importance_reason)) : M.metaImportance(item.importance)) : null;
  return [time, imp].filter(Boolean).join("｜");
}

export function keyboard(item, allTags, expanded = false) {
  const mark = (on, s) => (on ? "✅ " : "") + s;
  const tagBtn = (t) => ({ text: mark(item.selected_tag === t, t), callback_data: `t:${item.id}:${allTags.indexOf(t)}` });
  const rows = [];
  if (expanded) {
    for (let i = 0; i < allTags.length; i += 2) rows.push(allTags.slice(i, i + 2).map(tagBtn));
  } else {
    const shown = [...JSON.parse(item.candidate_tags || "[]")];
    if (item.selected_tag && !shown.includes(item.selected_tag)) shown.push(item.selected_tag);
    rows.push(shown.map(tagBtn));
    rows.push([{ text: B.moreTags, callback_data: `more:${item.id}` }]);
  }
  rows.push(IMPORTANCE.map((p) => ({ text: mark(item.importance === p, B.importance(p)), callback_data: `p:${item.id}:${p}` })));
  // 時長：LLM 已預選，三選一（點了只暫存，按「收下」才歸檔）
  const cur = depthOf(item);
  rows.push(DEPTHS.map((d) => ({ text: mark(cur === d, depthLabel(d)), callback_data: `dp:${item.id}:${DCODE[d]}` })));
  rows.push([{ text: B.accept, callback_data: `ok:${item.id}` }]);
  rows.push([{ text: B.noSave, callback_data: `rm:${item.id}` }]);
  return { inline_keyboard: rows };
}

const parseArr = (v) => { try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return []; } };

/** 回覆內容：標題、one_liner、前 3 條重點；被截斷加警示。其餘歸檔後在 Notion 看。 */
export const linkOf = (item) => item.original_url || item.url || null;
export const linkText = (item) => linkOf(item) || M.noLink;

/** opener：剛收藏的確認卡開場（人設括號動作在最前面；/pending 重送不帶） */
export function formatSummary(item, r, opener) {
  const lines = opener ? [opener, ""] : [];
  if (linkOf(item)) lines.push(`🔗 ${linkOf(item)}`, "");
  if (item.is_truncated) lines.push(M.summaryTruncated, "");
  lines.push(`📌 ${noCmd(item.title)}`);
  const author = item.author || postAuthor(linkOf(item));
  if (author) lines.push(M.summaryAuthor(noCmd(author)));
  lines.push("", noCmd(item.one_liner || item.summary || ""));
  const kp = parseArr(item.key_points).slice(0, 3);
  if (kp.length) lines.push("", ...kp.map((p) => `• ${noCmd(p)}`));
  if (r?.needsScreenshot) lines.push("", M.summaryIncomplete);
  lines.push("", metaLine(item), "", M.summaryAccept, M.summaryAutoArchive);
  return lines.join("\n");
}

export function pendingMenuText(items) {
  if (!items.length) return `${M.pendingMenuAsk}\n${M.pendingMenuNone}`;
  return clip(`${M.pendingMenuAsk}\n` + items.map((it, i) => `${i + 1}. ${noCmd(it.title) || M.untitled}${it.status === STATUS.UNSUMMARIZED ? M.unsummarized : ""}\n   ${linkText(it)}`).join("\n"));
}

export function pendingMenu(pid, items) {
  const rows = items.map((it) => [{ text: String(it.title || it.url || M.untitled).slice(0, 20), callback_data: `s:${pid}:${it.id}` }]);
  rows.push([{ text: B.saveAsNew, callback_data: `sn:${pid}` }, { text: B.cancel, callback_data: `sc:${pid}` }]);
  return { inline_keyboard: rows };
}

/** 導讀卡（每日推播與 /read 共用）：全部重點、清單、注意事項都來自 D1。超過 4096 字截斷並指向 Notion。 */
export function formatReading(item) {
  const kp = parseArr(item.key_points), li = parseArr(item.list_items), ca = parseArr(item.cautions);
  const lines = [`📖 ${noCmd(item.title) || M.untitledItem}`, `${item.selected_tag || "其他"}｜${item.platform || "其他"}${item.in_progress_at ? `｜${M.inProgress}` : ""}`, metaLine(item)];
  if (item.is_truncated) lines.push("", M.summaryTruncated);
  if (item.one_liner || item.summary) lines.push("", noCmd(item.one_liner || item.summary));
  if (kp.length) lines.push("", M.readingKeyPoints, ...kp.map((p) => `• ${noCmd(p)}`));
  if (li.length) lines.push("", M.readingList, ...li.map((x, i) => `${i + 1}. ${noCmd(x)}`));
  if (ca.length) lines.push("", M.readingCautions, ...ca.map((x) => `• ${noCmd(x)}`));
  const link = linkOf(item) ? `\n\n🔗 ${linkOf(item)}` : "";
  const body = lines.join("\n");
  if (body.length + link.length <= TG_LIMIT) return body + link;
  const note = `\n\n${M.readingTooLong}`;
  return clip(body, TG_LIMIT - note.length - link.length) + note + link;
}
