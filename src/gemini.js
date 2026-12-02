export const MODEL = "gemini-3.5-flash-lite";
export const TAGS = ["AI 新聞", "技術文章", "工具與開源", "課程學習", "其他"];

const strArr = (d) => ({ type: "array", items: { type: "string" }, description: d });
export const SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string", description: "20–30 字，格式「主題：關鍵結論或數字」" },
    one_liner: { type: "string", description: "40 字內，這篇在講什麼、讀完得到什麼" },
    key_points: { ...strArr("3–5 條，每條 40 字內，含具體資訊"), maxItems: 5 },
    list_items: { ...strArr("原文清單或步驟，依序列出，每項 40 字內，最多 12 項，沒有則空陣列"), maxItems: 12 },
    cautions: strArr("原文提到的限制、費用、時效、風險、前提；沒有則空陣列"),
    tags: { type: "array", items: { type: "string", enum: TAGS }, minItems: 2, maxItems: 2 },
    is_truncated: { type: "boolean" },
    needsScreenshot: { type: "boolean" },
    reason: { type: "string" },
  },
  required: ["title", "one_liner", "key_points", "list_items", "cautions", "tags", "is_truncated", "needsScreenshot", "reason"],
};

export const SYS = `你是個人收藏的整理助手。只根據我提供的貼文內容整理，不得補充原文沒有的資訊，也不要推測。輸出繁體中文（台灣用語）；英文內容翻成繁中，但產品名、指令、程式碼、網址保留原文。

欄位規則：
- title：20–30 字，格式「主題：關鍵結論或數字」。不含作者、帳號、平台名、emoji，也不要出現「貼文」「分享」字樣。
- one_liner：40 字內，說明這篇在講什麼、讀完得到什麼。
- key_points：3–5 條，每條 40 字內，要有具體資訊（數字、名稱、結論）。
- list_items：原文若有清單或步驟，依原順序完整列出，每項 40 字內，最多 12 項；沒有就回傳空陣列。
- cautions：原文提到的限制、費用、時效、風險、前提；沒有就回傳空陣列。
- tags：從 AI 新聞、技術文章、工具與開源、課程學習、其他選兩個不同的候選，可能性高者在前。
- is_truncated：原文結尾是「...」或「…」、明顯被截斷時為 true。
- needsScreenshot：內容被截斷、或重點在圖片／留言而文字沒涵蓋時為 true；已附截圖或補充內容且已補齊則為 false。
- reason：一句話說明缺什麼或為何不需要補。

不要評論貼文本身（不寫「貼文提到」「文字被截斷」「附圖」），完整性只放在 is_truncated、needsScreenshot 與 reason。內容被截斷時，只整理看得到的部分，不要推測後半段。內容本質是影片（例如 Instagram Reel，只有貼文文字沒有影片內容）、截圖補不到時，needsScreenshot 設 false，並在 reason 寫「影片內容無法由截圖補足」。Threads 只抓得到首則貼文，後續串文看不到。`;

export class GeminiError extends Error {
  constructor(kind, status) { super(kind); this.kind = kind; this.status = status; }
}

export function friendlyGeminiError(e) {
  const k = e?.status;
  if (k === 429) return "AI 摘要服務今天的免費額度或速率用完了，請稍後再試。";
  if (k === 503) return "AI 摘要服務目前忙線中，請稍後再試。";
  if (k === 402) return "AI 摘要服務額度不足（需要付費方案），請檢查帳號。";
  if (e?.kind === "timeout") return "AI 摘要服務逾時沒有回應。";
  return "AI 摘要服務回傳了無法解析的結果。";
}

function body(text, image, withThinking) {
  const parts = [{ text: "貼文內容：\n" + (text || "(無)") }];
  if (image) parts.push({ inlineData: { mimeType: image.mimeType, data: image.base64 } });
  const generationConfig = { responseMimeType: "application/json", responseJsonSchema: SCHEMA };
  // gemini-3.5-flash-lite 預設即為 minimal；明確指定以固定行為
  if (withThinking) generationConfig.thinkingConfig = { thinkingLevel: "minimal" };
  return JSON.stringify({ systemInstruction: { parts: [{ text: SYS }] }, contents: [{ role: "user", parts }], generationConfig });
}

async function post(env, text, image, withThinking) {
  try {
    return await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: body(text, image, withThinking),
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new GeminiError("timeout");
  }
}

async function callOnce(env, text, image) {
  let res = await post(env, text, image, true);
  // 若 thinking 參數被 API 拒絕（400），退回不帶該參數（模型預設本來就是 minimal）
  if (res.status === 400) {
    console.log(JSON.stringify({ ev: "gemini_thinking_rejected", http: 400 }));
    res = await post(env, text, image, false);
  }
  if (!res.ok) throw new GeminiError("http", res.status);
  try {
    const j = await res.json();
    return normalize(JSON.parse(j.candidates[0].content.parts.map((p) => p.text || "").join("")));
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
    title: out.title.trim(),
    one_liner: out.one_liner.trim(),
    key_points: arr(out.key_points, 5),
    list_items: arr(out.list_items, 12),
    cautions: arr(out.cautions, 10),
    tags: tags.slice(0, 2),
    is_truncated: !!out.is_truncated,
    needsScreenshot: !!out.needsScreenshot,
    reason: String(out.reason || ""),
  };
}

/** 最多重試 1 次（503／429／逾時）。402 與解析錯誤不重試。 */
export async function summarize(env, text, image, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  try {
    return await callOnce(env, text, image);
  } catch (e) {
    const retryable = e.kind === "timeout" || e.status === 503 || e.status === 429;
    if (!retryable) throw e;
    await sleep(2000);
    return await callOnce(env, text, image);
  }
}
