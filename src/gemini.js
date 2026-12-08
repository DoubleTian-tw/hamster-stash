import { COPY } from "./copy.js";
export const MODEL = "gemini-3.5-flash-lite";
export const TAGS = ["AI 新聞", "技術文章", "工具與開源", "課程學習", "其他"];
export const DEPTHS = ["快讀", "深讀"];

const strArr = (d) => ({ type: "array", items: { type: "string" }, description: d });
export const SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string", description: "20–30 字，格式「主題：關鍵結論或數字」；不得有連續重複的詞" },
    one_liner: { type: "string", description: "40 字內，這篇在講什麼、讀完得到什麼；不得有連續重複的詞" },
    key_points: { ...strArr("3–5 條，每條 40 字內，含具體資訊"), maxItems: 5 },
    list_items: { ...strArr("原文清單或步驟，依序列出，每項 40 字內，最多 12 項，沒有則空陣列"), maxItems: 12 },
    cautions: strArr("原文提到的限制、費用、時效、風險、前提；沒有則空陣列"),
    tags: { type: "array", items: { type: "string", enum: TAGS }, minItems: 2, maxItems: 2 },
    depth: { type: "string", enum: DEPTHS, description: "快讀＝看摘要就夠；深讀＝要找時間看原文或動手做" },
    is_truncated: { type: "boolean" },
    needsScreenshot: { type: "boolean" },
    reason: { type: "string" },
  },
  required: ["title", "one_liner", "key_points", "list_items", "cautions", "tags", "depth", "is_truncated", "needsScreenshot", "reason"],
};

export const SYS = `你是個人收藏的整理助手。只根據我提供的貼文內容整理，不得補充原文沒有的資訊，也不要推測。輸出繁體中文（台灣用語）；英文內容翻成繁中，但產品名、指令、程式碼、網址保留原文。

欄位規則：
- title：20–30 字，格式「主題：關鍵結論或數字」。不含作者、帳號、平台名、emoji，也不要出現「貼文」「分享」字樣。
- one_liner：40 字內，說明這篇在講什麼、讀完得到什麼。
- title 與 one_liner 不得出現連續重複的詞（例如「免費免費」「推出推出」），寫完請檢查一遍。
- key_points：3–5 條，每條 40 字內，要有具體資訊（數字、名稱、結論）。
- list_items：原文若有清單或步驟，依原順序完整列出，每項 40 字內，最多 12 項；沒有就回傳空陣列。
- cautions：原文提到的限制、費用、時效、風險、前提；沒有就回傳空陣列。
- tags：從 AI 新聞、技術文章、工具與開源、課程學習、其他選兩個不同的候選，可能性高者在前。
- depth：消化方式，只問一個問題：「看完摘要後，還要再花 5 分鐘以上看原文或動手做，才算吸收到嗎？」是 → 深讀，否 → 快讀。
  • 資源清單（課程目錄、書單、Awesome 系列、工具合集、學習網站介紹）→ 快讀：知道有這個資源就算消化，真的去上課或讀書是收藏以外的事。
  • 照著做的內容（設定教學、安裝步驟、工作流程）且摘要有具體操作步驟 → 深讀；只介紹某工具可以怎麼用、沒有步驟 → 快讀。
  • 課堂筆記、概念講解：重點在全文、摘要只抓到幾點 → 深讀。
  • 拿不準 → 快讀。
- is_truncated：原文結尾是「...」或「…」、明顯被截斷時為 true。
- needsScreenshot：內容被截斷、或重點在圖片／留言而文字沒涵蓋時為 true；已附截圖或補充內容且已補齊則為 false。
- reason：一句話說明缺什麼或為何不需要補。

不要評論貼文本身（不寫「貼文提到」「文字被截斷」「附圖」），完整性只放在 is_truncated、needsScreenshot 與 reason。內容被截斷時，只整理看得到的部分，不要推測後半段。內容本質是影片（例如 Instagram Reel，只有貼文文字沒有影片內容）、截圖補不到時，needsScreenshot 設 false，並在 reason 寫「影片內容無法由截圖補足」。Threads 只抓得到首則貼文，後續串文看不到。`;

/** 2–4 個中文字原封不動連續出現兩次者只留一次（免費免費→免費）；單字疊字（慢慢、看看）不動 */
export const dedupeRepeat = (s) => String(s).replace(/([\u4e00-\u9fff]{2,4})\1/g, "$1");

export class GeminiError extends Error {
  constructor(kind, status) { super(kind); this.kind = kind; this.status = status; }
}

export function friendlyGeminiError(e) {
  const k = e?.status;
  if (k === 429) return COPY.persona.quota;
  if (k === 402) return COPY.msg.geminiPayment;
  return COPY.persona.glitch; // 503、逾時、解析失敗：都是「這次沒整理成」，請稍後再丟一次
}

/** 摘要與補標共用同一組呼叫、逾時與重試規則，只差 schema／system／解析 */
const SUMMARY = { schema: SCHEMA, sys: SYS, parse: (o) => normalize(o) };

function body(text, image, withThinking, mode = SUMMARY) {
  const parts = [{ text: (mode.prefix || "貼文內容：\n") + (text || "(無)") }];
  if (image) parts.push({ inlineData: { mimeType: image.mimeType, data: image.base64 } });
  const generationConfig = { responseMimeType: "application/json", responseJsonSchema: mode.schema };
  // gemini-3.5-flash-lite 預設即為 minimal；明確指定以固定行為
  if (withThinking) generationConfig.thinkingConfig = { thinkingLevel: "minimal" };
  return JSON.stringify({ systemInstruction: { parts: [{ text: mode.sys }] }, contents: [{ role: "user", parts }], generationConfig });
}

// GEMINI_API_BASE 僅供本機 wrangler dev 指向假伺服器走流程；正式環境不設定
async function post(env, text, image, withThinking, mode) {
  try {
    return await fetch(`${env.GEMINI_API_BASE || "https://generativelanguage.googleapis.com"}/v1beta/models/${MODEL}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: body(text, image, withThinking, mode),
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new GeminiError("timeout");
  }
}

async function callOnce(env, text, image, mode = SUMMARY) {
  let res = await post(env, text, image, true, mode);
  // 若 thinking 參數被 API 拒絕（400），退回不帶該參數（模型預設本來就是 minimal）
  if (res.status === 400) {
    console.log(JSON.stringify({ ev: "gemini_thinking_rejected", http: 400 }));
    res = await post(env, text, image, false, mode);
  }
  if (!res.ok) throw new GeminiError("http", res.status);
  try {
    const j = await res.json();
    return mode.parse(JSON.parse(j.candidates[0].content.parts.map((p) => p.text || "").join("")));
  } catch {
    throw new GeminiError("parse");
  }
}

const arr = (a, max) => (Array.isArray(a) ? a.map((x) => String(x).trim()).filter(Boolean).slice(0, max) : []);

export function normalize(out) {
  const tags = [...new Set((out.tags || []).filter((t) => TAGS.includes(t)))];
  for (const t of TAGS) if (tags.length < 2 && !tags.includes(t)) tags.push(t);
  if (typeof out.title !== "string" || !out.title.trim() || typeof out.one_liner !== "string" || !out.one_liner.trim()) throw new GeminiError("parse");
  return {
    title: dedupeRepeat(out.title.trim()),
    one_liner: dedupeRepeat(out.one_liner.trim()),
    key_points: arr(out.key_points, 5),
    list_items: arr(out.list_items, 12),
    cautions: arr(out.cautions, 10),
    tags: tags.slice(0, 2),
    depth: DEPTHS.includes(out.depth) ? out.depth : "快讀",
    is_truncated: !!out.is_truncated,
    needsScreenshot: !!out.needsScreenshot,
    reason: String(out.reason || ""),
  };
}

async function withRetry(env, text, image, mode, sleep) {
  try {
    return await callOnce(env, text, image, mode);
  } catch (e) {
    const retryable = e.kind === "timeout" || e.status === 503 || e.status === 429;
    if (!retryable) throw e;
    await sleep(2000);
    return await callOnce(env, text, image, mode);
  }
}

/** 最多重試 1 次（503／429／逾時）。402 與解析錯誤不重試。 */
export const summarize = (env, text, image, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) => withRetry(env, text, image, SUMMARY, sleep);

// ---- 既有項目補標消化方式（/sort）：單次精簡呼叫，只回 depth ----
const DEPTH_SCHEMA = { type: "object", properties: { depth: { type: "string", enum: DEPTHS } }, required: ["depth"] };
const DEPTH_SYS = `你是個人收藏的整理助手。根據我提供的整理結果，只判斷「消化方式」。只問一個問題：「看完摘要後，還要再花 5 分鐘以上看原文或動手做，才算吸收到嗎？」是 → 深讀，否 → 快讀。
- 資源清單（課程目錄、書單、Awesome 系列、工具合集、學習網站介紹）→ 快讀：知道有這個資源就算消化，真的去上課或讀書是收藏以外的事。
- 照著做的內容（設定教學、安裝步驟、工作流程）且摘要有具體操作步驟 → 深讀；只介紹某工具可以怎麼用、沒有步驟 → 快讀。
- 課堂筆記、概念講解：重點在全文、摘要只抓到幾點 → 深讀。
- 拿不準 → 快讀。
只輸出 depth。`;
const DEPTH_MODE = {
  schema: DEPTH_SCHEMA, sys: DEPTH_SYS, prefix: "收藏內容：\n",
  parse: (o) => { if (!DEPTHS.includes(o?.depth)) throw new GeminiError("parse"); return { depth: o.depth }; },
};

const jarr = (v) => { try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return []; } };

/** 組給補標用的精簡內容：標籤、標題、一句話、重點、清單項數與原文長度＋原文前 1500 字 */
export function composeDepthInput(item) {
  const li = jarr(item.list_items), kp = jarr(item.key_points);
  const lines = [`標籤：${item.selected_tag || "—"}`, `標題：${item.title || ""}`, `一句話：${item.one_liner || item.summary || ""}`];
  if (kp.length) lines.push("重點：" + kp.join("；"));
  lines.push(`清單／步驟項數：${li.length}`);
  if (li.length) lines.push("清單／步驟：" + li.join("；"));
  lines.push(`原文長度：${(item.raw_text || "").length} 字${item.is_truncated ? "（被截斷）" : ""}`);
  if (item.raw_text) lines.push("原文節錄：\n" + item.raw_text.slice(0, 1500));
  return lines.join("\n");
}

/** 判斷一則已歸檔項目的消化方式；與摘要共用逾時（30 秒）與重試規則。回傳 { depth } */
export const classifyDepth = (env, item, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) =>
  withRetry(env, composeDepthInput(item), null, DEPTH_MODE, sleep);
