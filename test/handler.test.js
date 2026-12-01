import { describe, it, expect, vi } from "vitest";
import { handleUpdate } from "../src/handler.js";
import { makeDb, makeDeps, ENV, msg } from "./helpers.js";
import { GeminiError } from "../src/gemini.js";

const cb = (data, id = 1) => ({ callback_query: { id: "c", from: { id: 42 }, data, message: { message_id: 101, chat: { id: 42 } } } });

describe("handleUpdate", () => {
  it("忽略非授權使用者（不回覆）", async () => {
    const db = makeDb(), d = makeDeps();
    await handleUpdate({ message: { message_id: 1, from: { id: 7 }, chat: { id: 7 }, text: "hi" } }, ENV(db), d);
    expect(d.sent).toHaveLength(0);
    expect(db.raw.prepare("SELECT COUNT(*) c FROM items").get().c).toBe(0);
  });

  it("網址 → 摘要 → 兩個候選標籤＋重要度按鈕，狀態待確認", async () => {
    const db = makeDb(), d = makeDeps();
    await handleUpdate(msg("看這個 https://www.threads.com/share/abc"), ENV(db), d);
    const item = db.raw.prepare("SELECT * FROM items").get();
    expect(item.status).toBe("待確認");
    expect(item.url).toBe("https://www.threads.com/share/abc");
    const kb = d.sent[0].extra.reply_markup.inline_keyboard;
    expect(kb[0].map((b) => b.text)).toEqual(["AI 新聞", "其他"]);
    expect(kb[1][0].text).toContain("其他標籤");
    expect(kb[2].map((b) => b.text)).toEqual(["重要度 高", "重要度 中", "重要度 低"]);
  });

  it("需要截圖時提示；下一張照片綁定該項目並重算", async () => {
    const db = makeDb();
    const sum = vi.fn()
      .mockResolvedValueOnce({ summary: "x", tags: ["其他", "AI 新聞"], needsScreenshot: true, reason: "內文被截斷" })
      .mockResolvedValueOnce({ summary: "y", tags: ["技術文章", "其他"], needsScreenshot: true, reason: "仍要截圖" });
    const d = makeDeps({ summarize: sum });
    await handleUpdate(msg("https://example.com/a"), ENV(db), d);
    expect(d.sent[0].text).toContain("補一張截圖");
    await handleUpdate(msg(undefined, { photo: [{ file_id: "s", width: 90, height: 90 }, { file_id: "l", width: 1280, height: 960 }] , text: undefined}), ENV(db), d);
    expect(sum.mock.calls[1][2]).toEqual({ base64: "AAAA", mimeType: "image/jpeg" });
    const rows = db.raw.prepare("SELECT * FROM items").all();
    expect(rows).toHaveLength(1);
    expect(rows[0].summary).toBe("y");
    expect(rows[0].awaiting_screenshot).toBe(0); // 不再追問
  });

  it("標籤與重要度都選定才寫 Notion 並標記已歸檔", async () => {
    const db = makeDb(), archive = vi.fn(async () => "pg");
    const d = makeDeps({ archive });
    await handleUpdate(msg("https://example.com/a"), ENV(db), d);
    await handleUpdate(cb("t:1:0"), ENV(db), d);
    expect(archive).not.toHaveBeenCalled();
    await handleUpdate(cb("p:1:高"), ENV(db), d);
    expect(archive).toHaveBeenCalledTimes(1);
    const it = db.raw.prepare("SELECT * FROM items").get();
    expect(it).toMatchObject({ status: "已歸檔", notion_page_id: "pg", selected_tag: "AI 新聞", importance: "高" });
    expect(d.sent.at(-1).text).toContain("已歸檔");
    // 已歸檔後再按不會重複寫入
    await handleUpdate(cb("p:1:低"), ENV(db), d);
    expect(archive).toHaveBeenCalledTimes(1);
  });

  it("可從完整五類選其他標籤", async () => {
    const db = makeDb(), editSpy = vi.fn(async () => ({}));
    const d = makeDeps(); d.tg.editReplyMarkup = editSpy;
    await handleUpdate(msg("純文字內容"), ENV(db), d);
    await handleUpdate(cb("more:1"), ENV(db), d);
    const kb = editSpy.mock.calls[0][2].inline_keyboard.flat().map((b) => b.text);
    expect(kb).toEqual(expect.arrayContaining(["AI 新聞", "技術文章", "工具與開源", "課程學習", "其他"]));
    await handleUpdate(cb("t:1:3"), ENV(db), d);
    expect(db.raw.prepare("SELECT selected_tag FROM items").get().selected_tag).toBe("課程學習");
  });

  it("Notion 失敗：保留待確認、回報、不自動重試", async () => {
    const db = makeDb(), archive = vi.fn(async () => { throw new Error("notion 400"); });
    const d = makeDeps({ archive });
    await handleUpdate(msg("文字"), ENV(db), d);
    await handleUpdate(cb("t:1:0"), ENV(db), d);
    await handleUpdate(cb("p:1:中"), ENV(db), d);
    expect(archive).toHaveBeenCalledTimes(1);
    expect(db.raw.prepare("SELECT status FROM items").get().status).toBe("待確認");
    expect(d.sent.at(-1).text).toContain("寫入 Notion 失敗");
  });

  it("Gemini 503：存為未摘要並以白話回覆", async () => {
    const db = makeDb();
    const d = makeDeps({ summarize: async () => { throw new GeminiError("http", 503); } });
    await handleUpdate(msg("文字"), ENV(db), d);
    expect(db.raw.prepare("SELECT status FROM items").get().status).toBe("未摘要");
    expect(d.sent[0].text).toContain("忙線");
    expect(d.sent[0].text).toContain("未摘要");
  });

  it("抓取失敗且無其他文字：未摘要並回覆原因", async () => {
    const db = makeDb();
    const summarize = vi.fn();
    const d = makeDeps({ fetchPage: async () => ({ ok: false, reason: "對方網站回應 403" }), summarize });
    await handleUpdate(msg("https://example.com/x"), ENV(db), d);
    expect(summarize).not.toHaveBeenCalled();
    expect(db.raw.prepare("SELECT status FROM items").get().status).toBe("未摘要");
    expect(d.sent[0].text).toContain("403");
  });

  it("同一則 Telegram 訊息重送不會重複處理", async () => {
    const db = makeDb(), d = makeDeps();
    const u = msg("文字");
    await handleUpdate(u, ENV(db), d);
    await handleUpdate(u, ENV(db), d);
    expect(db.raw.prepare("SELECT COUNT(*) c FROM items").get().c).toBe(1);
    expect(d.sent).toHaveLength(1);
  });
});
