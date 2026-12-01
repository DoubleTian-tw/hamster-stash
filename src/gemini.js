export const MODEL = "gemini-3.5-flash-lite";
export const TAGS = ["AI 新聞", "技術文章", "工具與開源", "課程學習", "其他"];

export const SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string", description: "3 行繁體中文（台灣用語），每行一個貼文重點，以換行分隔" },
    tags: { type: "array", items: { type: "string", enum: TAGS }, minItems: 2, maxItems: 2, description: "兩個候選標籤，可能性高者在前" },
    needsScreenshot: { type: "boolean" },
    reason: { type: "string" },
  },
  required: ["summary", "tags", "needsScreenshot", "reason"],
};

export const SYS = `你是社群貼文收藏助手。使用者會提供貼文文字（可能附一張截圖），請輸出 JSON。

summary：
- 三行繁體中文（台灣用語），每行一個重點，以換行分隔。
- 只寫貼文本身的內容重點，嚴禁評論貼文：不可出現「貼文文字完整」「文字被截斷」「附上截圖」「內容不完整」這類句子，完整性問題只能寫在 needsScreenshot 與 reason。
- 內容若是清單或步驟，直接列出前幾項的名稱或步驟（例如「1. XXX、2. YYY、3. ZZZ」），不要只寫「附上清單」「列出多項工具」。
- 不要編造文字與截圖都沒有的內容。

tags：從固定清單選兩個不同的候選（AI 新聞、技術文章、工具與開源、課程學習、其他），可能性高的排第一。

needsScreenshot 與 reason：
- 文字結尾是「...」或「…」（被截斷），或重點在圖片／留言、文字沒涵蓋時，needsScreenshot=true，reason 一句話說明缺什麼。
- 若內容本質是影片（例如 Instagram Reel，只有貼文文字沒有影片內容），靜態截圖補不到，needsScreenshot=false，reason 寫「影片內容無法由截圖補足」。
- 若已附截圖且已補齊內容，needsScreenshot=false。
- Threads 只會抓到首則貼文，後續串文看不到；若貼文明顯是串文的開頭且重點在後面，可要求截圖。`;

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

async function callOnce(env, text, image) {
  const parts = [{ text: "貼文文字：\n" + (text || "(無)") }];
  if (image) parts.push({ inlineData: { mimeType: image.mimeType, data: image.base64 } });
  let res;
  try {
    res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYS }] },
        contents: [{ role: "user", parts }],
        generationConfig: { responseMimeType: "application/json", responseJsonSchema: SCHEMA },
      }),
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new GeminiError("timeout");
  }
  if (!res.ok) throw new GeminiError("http", res.status);
  try {
    const j = await res.json();
    const out = JSON.parse(j.candidates[0].content.parts.map((p) => p.text || "").join(""));
    return normalize(out);
  } catch {
    throw new GeminiError("parse");
  }
}

export function normalize(out) {
  const tags = [...new Set((out.tags || []).filter((t) => TAGS.includes(t)))];
  for (const t of TAGS) if (tags.length < 2 && !tags.includes(t)) tags.push(t);
  if (typeof out.summary !== "string" || !out.summary.trim()) throw new GeminiError("parse");
  return { summary: out.summary.trim(), tags: tags.slice(0, 2), needsScreenshot: !!out.needsScreenshot, reason: String(out.reason || "") };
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
