import { describe, it, expect, vi, afterEach } from "vitest";
import { meta, extractUrl, isSocial } from "../src/fetcher.js";
import { summarize, normalize, GeminiError, MODEL, SYS } from "../src/gemini.js";
import { pickPhoto, clip } from "../src/telegram.js";
import { buildDigest } from "../src/digest.js";
import { archiveToNotion, itemTitle } from "../src/notion.js";
import worker from "../src/index.js";
import { makeDb, ENV } from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());

describe("fetcher", () => {
  it("解碼 og 實體", () => {
    const html = `<meta property="og:description" content="a &amp; b &#x4e2d; &quot;q&quot;">`;
    expect(meta(html, "og:description")).toBe('a & b 中 "q"');
  });
  it("抽網址／辨識社群", () => {
    expect(extractUrl("看 https://a.com/x?y=1。")).toBe("https://a.com/x?y=1");
    expect(isSocial("https://www.threads.com/x")).toBe(true);
    expect(isSocial("https://example.com")).toBe(false);
  });
});

describe("gemini", () => {
  it("模型固定且 prompt 含已知缺點規則", () => {
    expect(MODEL).toBe("gemini-3.5-flash-lite");
    for (const s of ["嚴禁評論貼文", "清單或步驟", "影片內容無法由截圖補足"]) expect(SYS).toContain(s);
  });
  it("normalize 補足兩個不重複標籤", () => {
    expect(normalize({ summary: "x", tags: ["其他"], needsScreenshot: false }).tags).toHaveLength(2);
  });
  it("503 重試 1 次後成功；連續失敗只呼叫 2 次", async () => {
    const ok = { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({ summary: "s", tags: ["AI 新聞", "其他"], needsScreenshot: false, reason: "" }) }] } }] }) };
    const f = vi.fn().mockResolvedValueOnce({ ok: false, status: 503 }).mockResolvedValueOnce(ok);
    vi.stubGlobal("fetch", f);
    expect((await summarize({ GEMINI_API_KEY: "k" }, "t", null, { sleep: async () => {} })).summary).toBe("s");
    const g = vi.fn().mockResolvedValue({ ok: false, status: 429 });
    vi.stubGlobal("fetch", g);
    await expect(summarize({ GEMINI_API_KEY: "k" }, "t", null, { sleep: async () => {} })).rejects.toBeInstanceOf(GeminiError);
    expect(g).toHaveBeenCalledTimes(2);
  });
  it("402 不重試", async () => {
    const g = vi.fn().mockResolvedValue({ ok: false, status: 402 });
    vi.stubGlobal("fetch", g);
    await expect(summarize({ GEMINI_API_KEY: "k" }, "t", null)).rejects.toMatchObject({ status: 402 });
    expect(g).toHaveBeenCalledTimes(1);
  });
});

describe("telegram helpers", () => {
  it("挑不超過 1280px 的最大圖", () => {
    expect(pickPhoto([{ file_id: "a", width: 90, height: 60 }, { file_id: "b", width: 1280, height: 720 }, { file_id: "c", width: 2560, height: 1440 }])).toBe("b");
  });
  it("訊息截到 4096", () => {
    expect(clip("字".repeat(5000)).length).toBe(4096);
  });
});

describe("digest", () => {
  const add = (db, o) => db.raw.prepare("INSERT INTO items (chat_id,message_id,url,title,selected_tag,importance,status,created_at) VALUES (1,?,?,?,?,?,?,?)").run(o.m, o.url ?? null, o.title, o.tag ?? "其他", o.imp ?? null, o.status, o.at ?? new Date().toISOString());
  it("無項目", async () => {
    expect(await buildDigest(makeDb())).toBe("本週沒有新收藏。");
  });
  it("待確認筆數＋依重要度排序、排除舊的", async () => {
    const db = makeDb();
    add(db, { m: 1, title: "低的", imp: "低", status: "已歸檔" });
    add(db, { m: 2, title: "高的", imp: "高", status: "已歸檔", url: "https://x.y" });
    add(db, { m: 3, title: "舊的", imp: "高", status: "已歸檔", at: "2020-01-01T00:00:00Z" });
    add(db, { m: 4, title: "待", status: "待確認" });
    const t = await buildDigest(db);
    expect(t).toContain("待確認：1 筆");
    expect(t.indexOf("高的")).toBeLessThan(t.indexOf("低的"));
    expect(t).not.toContain("舊的");
    expect(t).toContain("https://x.y");
  });
});

describe("notion", () => {
  it("送出對應欄位", async () => {
    const f = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "p1" }) });
    vi.stubGlobal("fetch", f);
    const id = await archiveToNotion({ NOTION_TOKEN: "n", NOTION_DATA_SOURCE_ID: "d" }, { title: "T", url: "https://u", summary: "S", selected_tag: "其他", importance: "高" });
    expect(id).toBe("p1");
    const body = JSON.parse(f.mock.calls[0][1].body);
    expect(body.parent).toEqual({ type: "data_source_id", data_source_id: "d" });
    expect(f.mock.calls[0][1].headers["Notion-Version"]).toBe("2026-12-01");
    expect(Object.keys(body.properties).sort()).toEqual(["摘要", "日期", "標題", "標籤", "狀態", "連結", "重要度"].sort());
    expect(body.properties.狀態.select.name).toBe("已歸檔");
  });
  it("非 2xx 丟錯", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 400, text: async () => "bad" }));
    await expect(archiveToNotion({}, { summary: "", selected_tag: "x", importance: "高" })).rejects.toThrow("notion 400");
  });
  it("錯誤訊息不外洩 token", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401, text: async () => "bad token ntn_abc123XYZ and mytoken" }));
    const err = await archiveToNotion({ NOTION_TOKEN: "mytoken" }, { summary: "", selected_tag: "x", importance: "高" }).catch((e) => e);
    expect(err.message).not.toMatch(/mytoken|ntn_abc123XYZ/);
  });
  it("標題備援", () => {
    expect(itemTitle({ raw_text: "\n第一行\n二" })).toBe("第一行");
  });
});

describe("worker entry", () => {
  const env = { ...ENV(null), TELEGRAM_WEBHOOK_SECRET: "s3cret" };
  const ctx = { waitUntil: () => {} };
  const req = (path, headers = {}, method = "POST") => new Request("https://x" + path, { method, headers, body: method === "POST" ? "{}" : undefined });
  it("secret 錯誤 401、正確 200、其他路徑 404", async () => {
    expect((await worker.fetch(req("/telegram"), env, ctx)).status).toBe(401);
    expect((await worker.fetch(req("/telegram", { "X-Telegram-Bot-Api-Secret-Token": "bad" }), env, ctx)).status).toBe(401);
    expect((await worker.fetch(req("/telegram", { "X-Telegram-Bot-Api-Secret-Token": "s3cret" }), env, ctx)).status).toBe(200);
    expect((await worker.fetch(req("/probe", {}, "GET"), env, ctx)).status).toBe(404);
  });
});
