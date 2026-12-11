import { describe, it, expect } from "vitest";
import { readingMinutes, levelOfMinutes, estimateMinutes, estimateItem, CONTENT_TYPES, LEVEL_MEDIAN } from "../src/estimate.js";

const zh = (n) => "字".repeat(n);
const en = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");

describe("閱讀分鐘：中文字數 ÷400 ＋ 英文詞數 ÷200", () => {
  it("純中文、純英文、中英混合", () => {
    expect(readingMinutes(zh(400))).toBe(1);
    expect(readingMinutes(en(200))).toBe(1);
    expect(readingMinutes(`${zh(200)} ${en(100)}`)).toBe(1); // 0.5 + 0.5
    expect(readingMinutes("")).toBe(0);
    expect(readingMinutes(null)).toBe(0);
  });
  it("標點、空白、網址符號不算字；英文連字號與縮寫算一個詞", () => {
    expect(readingMinutes("，。！？ 、；：")).toBe(0);
    expect(readingMinutes("state-of-the-art don't")).toBeCloseTo(2 / 200, 10);
  });
  it("中文字夾英文詞：各算各的", () => {
    expect(readingMinutes("用 TypeScript 寫 Cloudflare Workers")).toBeCloseTo(2 / 400 + 3 / 200, 10);
  });
});

describe("分鐘 → 等級：<5 短讀、5–15 中讀、>15 長讀", () => {
  it("邊界 4.9／5／15／15.1", () => {
    expect(levelOfMinutes(4.9)).toBe("短讀");
    expect(levelOfMinutes(5)).toBe("中讀");
    expect(levelOfMinutes(15)).toBe("中讀");
    expect(levelOfMinutes(15.1)).toBe("長讀");
    expect(levelOfMinutes(0)).toBe("短讀");
    expect(levelOfMinutes(120)).toBe("長讀");
  });
});

describe("依內容類型換算", () => {
  const base = { raw_text: zh(2000) }; // 閱讀 5 分鐘
  it("新聞資訊、觀點心得：閱讀分鐘", () => {
    for (const content_type of ["新聞資訊", "觀點心得"]) expect(estimateMinutes({ ...base, content_type })).toBe(5);
  });
  it("資源清單：固定短讀，與字數無關", () => {
    const r = estimateItem({ content_type: "資源清單", raw_text: zh(20000) });
    expect(r.depth).toBe("短讀"); expect(r.est_minutes).toBeLessThan(5);
    expect(estimateMinutes({ content_type: "資源清單", raw_text: "" })).toBe(estimateMinutes({ content_type: "資源清單", raw_text: zh(20000) }));
  });
  it("工具教學：閱讀＋照做（hands_on_minutes）", () => {
    expect(estimateMinutes({ ...base, content_type: "工具教學", hands_on_minutes: 20 })).toBe(25);
    expect(estimateItem({ ...base, content_type: "工具教學", hands_on_minutes: 20 })).toEqual({ est_minutes: 25, depth: "長讀" });
  });
  it("工具介紹：不算動手時間，就算 LLM 填了 hands_on_minutes 也只算閱讀", () => {
    expect(estimateMinutes({ ...base, content_type: "工具介紹", hands_on_minutes: 30 })).toBe(5);
  });
  it("概念課程：閱讀 ×2", () => {
    expect(estimateMinutes({ ...base, content_type: "概念課程" })).toBe(10);
    expect(estimateItem({ raw_text: zh(1000), content_type: "概念課程" })).toEqual({ est_minutes: 5, depth: "中讀" });
  });
  it("hands_on_minutes 不合法（負數、非數字）當 0；沒有類型照閱讀算", () => {
    expect(estimateMinutes({ ...base, content_type: "工具教學", hands_on_minutes: -5 })).toBe(5);
    expect(estimateMinutes({ ...base, content_type: "工具教學", hands_on_minutes: "abc" })).toBe(5);
    expect(estimateMinutes({ ...base })).toBe(5);
  });
  it("六種類型都有處理", () => {
    expect(CONTENT_TYPES).toHaveLength(6);
    for (const content_type of CONTENT_TYPES) expect(Number.isFinite(estimateMinutes({ content_type, raw_text: zh(800), hands_on_minutes: 5 }))).toBe(true);
  });
});

describe("estimateItem：等級看未取整的分鐘，顯示的整數分鐘與等級一致", () => {
  it("邊界：1960 字＝4.9 分鐘→短讀（約 4 分鐘）；2000 字＝5→中讀；6000 字＝15→中讀；6040 字＝15.1→長讀（約 16 分鐘）", () => {
    expect(estimateItem({ raw_text: zh(1960) })).toEqual({ est_minutes: 4, depth: "短讀" });
    expect(estimateItem({ raw_text: zh(2000) })).toEqual({ est_minutes: 5, depth: "中讀" });
    expect(estimateItem({ raw_text: zh(6000) })).toEqual({ est_minutes: 15, depth: "中讀" });
    expect(estimateItem({ raw_text: zh(6040) })).toEqual({ est_minutes: 16, depth: "長讀" });
  });
  it("空白或極短原文：至少 1 分鐘、短讀", () => {
    expect(estimateItem({ raw_text: "" })).toEqual({ est_minutes: 1, depth: "短讀" });
    expect(estimateItem({})).toEqual({ est_minutes: 1, depth: "短讀" });
  });
  it("原文被截斷：用 level_override，分鐘取該級中位數；不合法的值忽略", () => {
    expect(estimateItem({ raw_text: zh(100), level_override: "長讀" })).toEqual({ est_minutes: LEVEL_MEDIAN.長讀, depth: "長讀" });
    expect(estimateItem({ raw_text: zh(100), level_override: "中讀" })).toEqual({ est_minutes: 10, depth: "中讀" });
    expect(estimateItem({ raw_text: zh(100), level_override: "短讀" })).toEqual({ est_minutes: 3, depth: "短讀" });
    expect(estimateItem({ raw_text: zh(100), level_override: "快讀" })).toEqual({ est_minutes: 1, depth: "短讀" });
    expect(estimateItem({ raw_text: zh(100), level_override: null })).toEqual({ est_minutes: 1, depth: "短讀" });
  });
  it("資源清單不吃 level_override（固定短讀）", () => {
    expect(estimateItem({ content_type: "資源清單", level_override: "長讀" }).depth).toBe("短讀");
  });
  it("中位數落在各自的等級內", () => {
    for (const [lv, m] of Object.entries(LEVEL_MEDIAN)) expect(levelOfMinutes(m)).toBe(lv);
  });
});
