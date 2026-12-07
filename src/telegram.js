import { MENU_COMMANDS } from "./commands.js";
import { DEPTH, depthOf, depthLabel } from "./db.js";

export const TG_LIMIT = 4096;

export function clip(s, n = TG_LIMIT) {
  s = String(s ?? "");
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}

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
    rows.push([{ text: "其他標籤…", callback_data: `more:${item.id}` }]);
  }
  rows.push(IMPORTANCE.map((p) => ({ text: mark(item.importance === p, `重要度 ${p}`), callback_data: `p:${item.id}:${p}` })));
  // 消化方式：Gemini 已預選，一顆按鈕切換；不是必按步驟
  const cur = depthOf(item);
  const other = cur === DEPTH.DEEP ? DEPTH.QUICK : DEPTH.DEEP;
  rows.push([{ text: `消化方式：${depthLabel(cur)}（點此改${other}）`, callback_data: `dp:${item.id}` }]);
  rows.push([{ text: "🗑 不收藏", callback_data: `rm:${item.id}` }]);
  return { inline_keyboard: rows };
}

const parseArr = (v) => { try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return []; } };

/** 回覆內容：標題、one_liner、前 3 條重點；被截斷加警示。其餘歸檔後在 Notion 看。 */
export const linkOf = (item) => item.original_url || item.url || null;
export const linkText = (item) => linkOf(item) || "（無連結）";

export function formatSummary(item, r) {
  const lines = [];
  if (linkOf(item)) lines.push(`🔗 ${linkOf(item)}`, "");
  if (item.is_truncated) lines.push("⚠️ 原文被截斷，可能不完整", "");
  lines.push(`📌 ${item.title}`, "", item.one_liner || item.summary || "");
  const kp = parseArr(item.key_points).slice(0, 3);
  if (kp.length) lines.push("", ...kp.map((p) => `• ${p}`));
  if (r?.needsScreenshot) lines.push("", "內容看起來不完整。請優先貼上原文文字（長按複製後用 /save 貼上，或回覆這則訊息），複製不到再傳截圖。");
  lines.push("", `消化方式已預選「${depthLabel(depthOf(item))}」，不對可按下方按鈕切換。`, "請選擇標籤與重要度（兩個都選好才會歸檔）：");
  return lines.join("\n");
}

export function pendingMenuText(items) {
  if (!items.length) return "這段內容要放到哪一則？\n（目前沒有待補內容的項目，可存成新收藏）";
  return clip("這段內容要放到哪一則？\n" + items.map((it, i) => `${i + 1}. ${it.title || "未命名"}\n   ${linkText(it)}`).join("\n"));
}

export function pendingMenu(pid, items) {
  const rows = items.map((it) => [{ text: String(it.title || it.url || "未命名").slice(0, 20), callback_data: `s:${pid}:${it.id}` }]);
  rows.push([{ text: "存成新收藏", callback_data: `sn:${pid}` }, { text: "取消", callback_data: `sc:${pid}` }]);
  return { inline_keyboard: rows };
}

/** 導讀卡（每日推播與 /read 共用）：全部重點、清單、注意事項都來自 D1。超過 4096 字截斷並指向 Notion。 */
export function formatReading(item) {
  const kp = parseArr(item.key_points), li = parseArr(item.list_items), ca = parseArr(item.cautions);
  const lines = [`📖 ${item.title || "未命名收藏"}`, `${item.selected_tag || "其他"}｜${item.importance || "—"}｜${item.platform || "其他"}｜${depthLabel(depthOf(item))}${item.in_progress_at ? "｜🚧 進行中" : ""}`];
  if (item.is_truncated) lines.push("", "⚠️ 原文被截斷，可能不完整");
  if (item.one_liner || item.summary) lines.push("", item.one_liner || item.summary);
  if (kp.length) lines.push("", "重點", ...kp.map((p) => `• ${p}`));
  if (li.length) lines.push("", "清單／步驟", ...li.map((x, i) => `${i + 1}. ${x}`));
  if (ca.length) lines.push("", "注意事項", ...ca.map((x) => `• ${x}`));
  const link = linkOf(item) ? `\n\n🔗 ${linkOf(item)}` : "";
  const body = lines.join("\n");
  if (body.length + link.length <= TG_LIMIT) return body + link;
  const note = "\n\n（內容過長已截斷，完整內容請在 Notion 看）";
  return clip(body, TG_LIMIT - note.length - link.length) + note + link;
}
