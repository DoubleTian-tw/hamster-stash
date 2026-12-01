export const TG_LIMIT = 4096;

export function clip(s, n = TG_LIMIT) {
  s = String(s ?? "");
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}

export function createTelegram(env) {
  const base = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}`;
  async function call(method, body) {
    const res = await fetch(`${base}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await res.json().catch(() => ({}));
    console.log(JSON.stringify({ ev: "tg_call", method, http: res.status, ok: res.ok && j.ok !== false, error_code: j.error_code, description: j.description ? String(j.description).slice(0, 120) : undefined }));
    if (!res.ok || j.ok === false) throw new Error(`telegram ${method} ${res.status}`);
    return j.result;
  }
  return {
    sendMessage: (chat_id, text, extra = {}) => call("sendMessage", { chat_id, text: clip(text), disable_web_page_preview: true, ...extra }),
    editReplyMarkup: (chat_id, message_id, reply_markup) => call("editMessageReplyMarkup", { chat_id, message_id, reply_markup }),
    answerCallback: (id, text) => call("answerCallbackQuery", { callback_query_id: id, text }),
    async downloadPhoto(file_id) {
      const f = await call("getFile", { file_id });
      const res = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${f.file_path}`);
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
  return { inline_keyboard: rows };
}
