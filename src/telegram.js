import { MENU_COMMANDS } from "./commands.js";
import { DEPTH, depthOf, depthLabel } from "./db.js";
import { COPY } from "./copy.js";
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
  // 消化方式：Gemini 已預選，一顆按鈕切換；不是必按步驟
  const cur = depthOf(item);
  const other = cur === DEPTH.DEEP ? DEPTH.QUICK : DEPTH.DEEP;
  rows.push([{ text: B.depthToggle(depthLabel(cur), depthLabel(other)), callback_data: `dp:${item.id}` }]);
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
  lines.push(`📌 ${noCmd(item.title)}`, "", noCmd(item.one_liner || item.summary || ""));
  const kp = parseArr(item.key_points).slice(0, 3);
  if (kp.length) lines.push("", ...kp.map((p) => `• ${noCmd(p)}`));
  if (r?.needsScreenshot) lines.push("", M.summaryIncomplete);
  lines.push("", M.summaryDepth(depthLabel(depthOf(item))), M.summaryChoose);
  return lines.join("\n");
}

export function pendingMenuText(items) {
  if (!items.length) return `${M.pendingMenuAsk}\n${M.pendingMenuNone}`;
  return clip(`${M.pendingMenuAsk}\n` + items.map((it, i) => `${i + 1}. ${noCmd(it.title) || M.untitled}\n   ${linkText(it)}`).join("\n"));
}

export function pendingMenu(pid, items) {
  const rows = items.map((it) => [{ text: String(it.title || it.url || M.untitled).slice(0, 20), callback_data: `s:${pid}:${it.id}` }]);
  rows.push([{ text: B.saveAsNew, callback_data: `sn:${pid}` }, { text: B.cancel, callback_data: `sc:${pid}` }]);
  return { inline_keyboard: rows };
}

/** 導讀卡（每日推播與 /read 共用）：全部重點、清單、注意事項都來自 D1。超過 4096 字截斷並指向 Notion。 */
export function formatReading(item) {
  const kp = parseArr(item.key_points), li = parseArr(item.list_items), ca = parseArr(item.cautions);
  const lines = [`📖 ${noCmd(item.title) || M.untitledItem}`, `${item.selected_tag || "其他"}｜${item.importance || "—"}｜${item.platform || "其他"}｜${depthLabel(depthOf(item))}${item.in_progress_at ? `｜${M.inProgress}` : ""}`];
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
