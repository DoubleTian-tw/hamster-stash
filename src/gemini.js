import { COPY } from "./copy.js";
import { CONTENT_TYPES, DEFAULT_CONTENT_TYPE } from "./estimate.js";
import { careListText } from "./profile.js";
import { DEPTHS } from "./db.js";
export const MODEL = "gemini-3.5-flash-lite";
export const TAGS = ["AI 新聞", "技術文章", "工具與開源", "課程學習", "其他"];
export const LEVELS = ["高", "中", "低"];
export { CONTENT_TYPES };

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
    content_type: { type: "string", enum: CONTENT_TYPES, description: "內容類型；程式依類型與字數換算閱讀分鐘" },
    hands_on_minutes: { type: "integer", description: "只有「工具教學」才填：照步驟安裝設定大約要花幾分鐘（不含閱讀）；其他類型填 0" },
    level_override: { type: "string", enum: DEPTHS, description: "只在原文抓不完整時才填：依內容判斷全文實際的時長等級；原文完整就不要填" },
    importance: { type: "string", enum: LEVELS, description: "對 owner 的重要度" },
    importance_reason: { type: "string", description: "一句話理由（20 字內），說明依據" },
    is_truncated: { type: "boolean" },
    needsScreenshot: { type: "boolean" },
    reason: { type: "string" },
  },
  required: ["title", "one_liner", "key_points", "list_items", "cautions", "tags", "content_type", "hands_on_minutes", "importance", "importance_reason", "is_truncated", "needsScreenshot", "reason"],
};

/**
 * 內容類型與重要度的判斷準則：主摘要（SYS）與補標（DEPTH_SYS）共用同一份，兩處不會不一致。
 * 時長（短讀／中讀／長讀）不由 LLM 直接給，而是程式依「內容類型＋原文字數」換算（src/estimate.js）；
 * LLM 只在原文抓不完整時用 level_override 指定等級。
 */
export const RUBRIC = `- content_type：內容類型，六選一：
  • 新聞資訊：新聞、發布消息、產業動態、單則資訊。
  • 資源清單：課程目錄、書單、Awesome 系列、工具合集、學習網站介紹——知道有這個資源就算消化，真的去上課或讀書是收藏以外的事。
  • 工具教學：照著步驟安裝、設定、操作的教學（設定教學、安裝步驟、工作流程）。
  • 工具介紹：只介紹工具的用途或用法，看完摘要再跟 AI 討論就能了解、不需要照步驟動手（例如 Antigravity 的用法）。
  • 概念課程：課堂筆記、概念講解、課程內容，需要咀嚼理解。
  • 觀點心得：個人觀點、經驗分享、心得評論。
- hands_on_minutes：只有「工具教學」才填，估計照步驟動手大約幾分鐘（不含閱讀）；工具介紹與其他類型一律填 0，不算動手時間。
- level_override：只在原文抓不完整時才填（原文被截斷，或只抓到網頁簡介、貼文開頭，而全文明顯更長，例如文章、課程、影片、長文的連結頁）：依內容判斷全文閱讀約需短讀（5 分鐘內）、中讀（5–15 分鐘）、長讀（15 分鐘以上）哪一級。原文完整就不要填，時長由程式依類型與字數計算。
- importance：這則對我的重要度（高、中、低）。先用通用規則判斷——時效性（過期就沒價值的降級）、可行動（看完就能動手或用在求職、專案的升級）、長期價值（長期參考的升級）、資訊密度（灌水、重複的降級）；再對照我的在乎清單：
${careListText()}
  內容符合清單主題就依該級為基準，再用通用規則微調；沒有對應清單主題就只用通用規則，拿不準給「中」。
- importance_reason：一句話（20 字內）說明重要度的依據，例如「對應求職面試準備」；不得有連續重複的詞。`;

export const SYS = `你是個人收藏的整理助手。只根據我提供的貼文內容整理，不得補充原文沒有的資訊，也不要推測。輸出繁體中文（台灣用語）；英文內容翻成繁中，但產品名、指令、程式碼、網址保留原文。

欄位規則：
- title：20–30 字，格式「主題：關鍵結論或數字」。不含作者、帳號、平台名、emoji，也不要出現「貼文」「分享」字樣。
- one_liner：40 字內，說明這篇在講什麼、讀完得到什麼。
- title 與 one_liner 不得出現連續重複的詞（例如「免費免費」「推出推出」），寫完請檢查一遍。
- key_points：3–5 條，每條 40 字內，要有具體資訊（數字、名稱、結論）。
- list_items：原文若有清單或步驟，依原順序完整列出，每項 40 字內，最多 12 項；沒有就回傳空陣列。
- cautions：原文提到的限制、費用、時效、風險、前提；沒有就回傳空陣列。
- tags：從 AI 新聞、技術文章、工具與開源、課程學習、其他選兩個不同的候選，可能性高者在前。
${RUBRIC}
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

/** 內容類型、動手分鐘、原文不完整時的等級、重要度與理由（摘要與補標共用的解析）。不合法的值退回預設，不拋錯 */
function judgement(out) {
  const hands = Math.round(Number(out?.hands_on_minutes));
  const content_type = CONTENT_TYPES.includes(out?.content_type) ? out.content_type : DEFAULT_CONTENT_TYPE;
  return {
    content_type,
    hands_on_minutes: content_type === "工具教學" && hands > 0 ? Math.min(hands, 600) : 0,
    level_override: DEPTHS.includes(out?.level_override) ? out.level_override : null,
    importance: LEVELS.includes(out?.importance) ? out.importance : "中",
    importance_reason: dedupeRepeat(String(out?.importance_reason || "").trim()).slice(0, 40),
  };
}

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
    ...judgement(out),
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

// ---- 既有項目重判（/sort）：單次精簡呼叫，只回內容類型、動手分鐘、等級覆寫與重要度；準則與主摘要共用 RUBRIC ----
const DEPTH_SCHEMA = {
  type: "object",
  properties: Object.fromEntries(["content_type", "hands_on_minutes", "level_override", "importance", "importance_reason"].map((k) => [k, SCHEMA.properties[k]])),
  required: ["content_type", "hands_on_minutes", "importance", "importance_reason"],
};
const DEPTH_SYS = `你是個人收藏的整理助手。根據我提供的整理結果，只判斷下列欄位，不要改寫摘要。輸出繁體中文（台灣用語）。
${RUBRIC}
只輸出這些欄位。`;
const DEPTH_MODE = {
  schema: DEPTH_SCHEMA, sys: DEPTH_SYS, prefix: "收藏內容：\n",
  parse: (o) => {
    if (!CONTENT_TYPES.includes(o?.content_type) || !LEVELS.includes(o?.importance)) throw new GeminiError("parse");
    return judgement(o);
  },
};

const jarr = (v) => { try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return []; } };

/** 組給補標用的精簡內容：標籤、標題、一句話、重點、清單項數與原文長度＋原文前 1500 字 */
export function composeDepthInput(item) {
  const li = jarr(item.list_items), kp = jarr(item.key_points);
  const lines = [`平台：${item.platform || "其他"}`, `標籤：${item.selected_tag || "—"}`, `標題：${item.title || ""}`, `一句話：${item.one_liner || item.summary || ""}`];
  if (kp.length) lines.push("重點：" + kp.join("；"));
  lines.push(`清單／步驟項數：${li.length}`);
  if (li.length) lines.push("清單／步驟：" + li.join("；"));
  lines.push(`原文長度：${(item.raw_text || "").length} 字${item.is_truncated ? "（被截斷）" : ""}`);
  if (item.raw_text) lines.push("原文節錄：\n" + item.raw_text.slice(0, 1500));
  return lines.join("\n");
}

/** 重判一則已歸檔項目的內容類型與重要度；與摘要共用逾時（30 秒）與重試規則。回傳 { content_type, hands_on_minutes, level_override, importance, importance_reason }，時長由呼叫端用 estimateItem 換算 */
export const classifyDepth = (env, item, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) =>
  withRetry(env, composeDepthInput(item), null, DEPTH_MODE, sleep);

// ---- 拆課（/learn 的「📚 挑課」）：資源清單類收藏 → 一門一門的課，單次精簡呼叫 ----
export const COURSE_SUMMARY_MAX = 30;
const COURSE_NAME_MAX = 40;
export const COURSE_MAX = 20;
const COURSE_SCHEMA = {
  type: "object",
  properties: {
    courses: {
      type: "array", maxItems: COURSE_MAX,
      description: "原文提到的課程，一門一筆，依原順序；原文沒有具體課程就回傳空陣列",
      items: {
        type: "object",
        properties: {
          name: { type: "string", description: "課程名稱，沿用原文，不含連結" },
          summary: { type: "string", description: `${COURSE_SUMMARY_MAX} 字內，這門課教什麼；不含連結` },
        },
        required: ["name", "summary"],
      },
    },
  },
  required: ["courses"],
};
const COURSE_SYS = `你是個人收藏的整理助手。從我提供的內容挑出提到的「課程」，一門一筆。只根據內容整理，不得補充原文沒有的課程，也不要推測。輸出繁體中文（台灣用語）；課名與產品名保留原文寫法。
- name：課程名稱，不含連結、平台名與編號。
- summary：${COURSE_SUMMARY_MAX} 字內，說明這門課教什麼；不含連結。
- 沒有具體課程（只是工具、文章、新聞）就回傳空陣列。`;

const URL_RE = /(?:https?:\/\/|www\.)\S+/gi;
const cleanCourseText = (s) => dedupeRepeat(String(s ?? "").replace(URL_RE, "").replace(/\s+/g, " ").trim());
const clipChars = (s, n) => { const a = [...s]; return a.length <= n ? s : a.slice(0, n - 1).join("") + "…"; };

/** 拆課結果整理：去連結、課名與摘要截長、同名只留一筆、沒有課名的丟掉；解析不出來就是空陣列，不拋錯 */
export function normalizeCourses(out) {
  const seen = new Set(), list = [];
  for (const c of Array.isArray(out?.courses) ? out.courses : []) {
    const name = clipChars(cleanCourseText(c?.name), COURSE_NAME_MAX);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    list.push({ name, summary: clipChars(cleanCourseText(c?.summary), COURSE_SUMMARY_MAX) });
    if (list.length >= COURSE_MAX) break;
  }
  return list;
}

const COURSE_MODE = { schema: COURSE_SCHEMA, sys: COURSE_SYS, prefix: "收藏內容：\n", parse: (o) => ({ courses: normalizeCourses(o) }) };

/**
 * 把資源清單類收藏的原文拆成一門一門的課：回傳 [{ name, summary }]（摘要 ≤30 字、不含連結）。
 * 與摘要共用逾時（30 秒）與重試規則；單次呼叫。原文是空的就不呼叫，直接回空陣列。
 */
export async function extractCourses(env, raw_text, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const text = String(raw_text ?? "").trim();
  if (!text) return [];
  return (await withRetry(env, text.slice(0, 6000), null, COURSE_MODE, sleep)).courses;
}
