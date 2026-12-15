import { DEPTH } from "./db.js";
import { WEB_DESCRIPTION_ONLY, WEB_BODY_EXCERPT } from "./fetcher.js";

/** 內容類型（LLM 判斷）。分鐘換算依類型而不同，見 estimateMinutes */
export const CONTENT_TYPES = ["新聞資訊", "資源清單", "工具教學", "工具介紹", "概念課程", "觀點心得"];
export const DEFAULT_CONTENT_TYPE = "新聞資訊";

/** 閱讀速度：中文每分鐘 400 字、英文每分鐘 200 詞 */
export const CJK_PER_MIN = 400;
export const WORDS_PER_MIN = 200;
/** 等級邊界：<5 短讀、5–15 中讀、>15 長讀 */
export const SHORT_MAX = 5;
export const MID_MAX = 15;
/** 各級中位數（原文被截斷、由 LLM 直接指定等級時用；長讀沒有上限，取 30） */
export const LEVEL_MEDIAN = { [DEPTH.SHORT]: 3, [DEPTH.MID]: 10, [DEPTH.LONG]: 30 };
/** 資源清單固定短讀：知道有這個資源就算消化 */
export const RESOURCE_LIST_MINUTES = 3;

const CJK = /[㐀-鿿豈-﫿]/g;
const WORD = /[A-Za-z0-9]+(?:['’\-][A-Za-z0-9]+)*/g;

/** 閱讀分鐘（未取整）：中文字數 ÷400 ＋ 英文詞數 ÷200 */
export function readingMinutes(text) {
  const s = String(text ?? "");
  const cjk = (s.match(CJK) || []).length;
  const words = (s.replace(CJK, " ").match(WORD) || []).length;
  return cjk / CJK_PER_MIN + words / WORDS_PER_MIN;
}

/** 分鐘 → 等級：<5 短讀、5–15 中讀、>15 長讀 */
export const levelOfMinutes = (m) => (m < SHORT_MAX ? DEPTH.SHORT : m <= MID_MAX ? DEPTH.MID : DEPTH.LONG);

const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

/**
 * 依內容類型＋原文字數算分鐘（未取整）：
 * 資源清單＝固定短讀；工具教學＝閱讀＋照做（hands_on）；概念課程＝閱讀×2；其餘＝閱讀。
 * 工具介紹（只要跟 AI 討論了解）不算動手時間，所以只有「工具教學」才加 hands_on。
 */
export function estimateMinutes({ content_type, raw_text, hands_on_minutes }) {
  const text = String(raw_text ?? "");
  const read = readingMinutes(text.startsWith(WEB_BODY_EXCERPT) ? text.slice(WEB_BODY_EXCERPT.length) : text);
  switch (content_type) {
    case "資源清單": return RESOURCE_LIST_MINUTES;
    case "工具教學": return read + num(hands_on_minutes);
    case "概念課程": return read * 2;
    default: return read;
  }
}

/**
 * 一則收藏的時長：{ est_minutes（整數，至少 1）, depth（短讀／中讀／長讀） }。
 * - 有 level_override（原文被截斷、LLM 依內容判斷全文時長）：用它，分鐘取該級中位數（資源清單固定短讀，不吃 override）
 * - 否則：等級依未取整的分鐘判斷（4.9→短讀、5→中讀、15→中讀、15.1→長讀）；顯示用的整數分鐘四捨五入後再夾進該級範圍
 *   （4.9 顯示「約 4 分鐘」、15.1 顯示「約 16 分鐘」），卡片上的數字與等級才不會互相矛盾
 */
export function estimateItem({ content_type, raw_text, hands_on_minutes, level_override } = {}) {
  const text = String(raw_text ?? "");
  const resourceList = content_type === "資源清單";
  const descriptionOnly = text.startsWith(WEB_DESCRIPTION_ONLY);
  const override = Object.hasOwn(LEVEL_MEDIAN, level_override) ? level_override : null;
  if (!resourceList && (override || descriptionOnly)) {
    const depth = override ?? DEPTH.MID;
    return { est_minutes: LEVEL_MEDIAN[depth], depth };
  }
  const measured = estimateMinutes({ content_type, raw_text, hands_on_minutes });
  const exact = !resourceList && text.startsWith(WEB_BODY_EXCERPT) ? Math.max(SHORT_MAX, measured) : measured;
  const depth = levelOfMinutes(exact);
  let m = Math.max(1, Math.round(exact));
  if (depth === DEPTH.SHORT) m = Math.min(m, SHORT_MAX - 1);
  else if (depth === DEPTH.MID) m = Math.min(Math.max(m, SHORT_MAX), MID_MAX);
  else m = Math.max(m, MID_MAX + 1);
  return { est_minutes: m, depth };
}
