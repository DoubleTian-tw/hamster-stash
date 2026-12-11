import { describe, it, expect, vi, afterEach } from "vitest";
import { meta, extractUrl, extractUrls, normalizeUrl, platformOf, isSocial } from "../src/fetcher.js";
import { summarize, normalize, GeminiError, MODEL, SYS } from "../src/gemini.js";
import { pickPhoto, clip } from "../src/telegram.js";
import { buildDigest } from "../src/digest.js";
import { archiveToNotion, itemTitle, buildChildren } from "../src/notion.js";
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

describe("連結處理", () => {
  it("正規化去追蹤參數", () => {
    expect(normalizeUrl("https://www.Instagram.com/reel/AbC/?igsh=x&utm_source=y#z")).toBe("https://instagram.com/reel/AbC");
    expect(normalizeUrl("https://www.facebook.com/share/p/1/?mibextid=a&fbclid=b")).toBe(normalizeUrl("https://facebook.com/share/p/1"));
    expect(normalizeUrl("https://a.com/x?id=2&utm_x=1&b=1")).toBe("https://a.com/x?b=1&id=2");
  });
  it("平台判斷", () => {
    expect(platformOf("https://www.threads.com/x")).toBe("Threads");
    expect(platformOf("https://threads.net/x")).toBe("Threads");
    expect(platformOf("https://www.instagram.com/reel/1")).toBe("IG");
    expect(platformOf("https://fb.watch/x")).toBe("FB");
    expect(platformOf("https://m.facebook.com/x")).toBe("FB");
    expect(platformOf("https://example.com")).toBe("其他");
  });
  it("抽出多個不重複網址", () => {
    expect(extractUrls("a https://a.com b https://b.com https://a.com")).toEqual(["https://a.com", "https://b.com"]);
  });
});

describe("gemini", () => {
  it("模型固定且 prompt 含已知缺點規則", () => {
    expect(MODEL).toBe("gemini-3.5-flash-lite");
    for (const s of ["不要評論貼文本身", "清單或步驟", "影片內容", "不得補充原文沒有的資訊"]) expect(SYS).toContain(s);
  });
  it("normalize 補足兩個不重複標籤", () => {
    expect(normalize({ title: "x", one_liner: "y", tags: ["其他"] }).tags).toHaveLength(2);
  });
  it("503 重試 1 次後成功；連續失敗只呼叫 2 次", async () => {
    const ok = { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({ title: "s", one_liner: "o", key_points: [], list_items: [], cautions: [], tags: ["AI 新聞", "其他"], is_truncated: false, needsScreenshot: false, reason: "" }) }] } }] }) };
    const f = vi.fn().mockResolvedValueOnce({ ok: false, status: 503 }).mockResolvedValueOnce(ok);
    vi.stubGlobal("fetch", f);
    expect((await summarize({ GEMINI_API_KEY: "k" }, "t", null, { sleep: async () => {} })).title).toBe("s");
    const g = vi.fn().mockResolvedValue({ ok: false, status: 429 });
    vi.stubGlobal("fetch", g);
    await expect(summarize({ GEMINI_API_KEY: "k" }, "t", null, { sleep: async () => {} })).rejects.toBeInstanceOf(GeminiError);
    expect(g).toHaveBeenCalledTimes(2);
  });
  it("thinking 參數被拒（400）時退回不帶參數", async () => {
    const good = { title: "t", one_liner: "o", key_points: ["a"], list_items: [], cautions: [], tags: ["其他", "AI 新聞"], is_truncated: false, needsScreenshot: false, reason: "" };
    const ok = { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(good) }] } }] }) };
    const f = vi.fn().mockResolvedValueOnce({ ok: false, status: 400 }).mockResolvedValueOnce(ok);
    vi.stubGlobal("fetch", f);
    const r = await summarize({ GEMINI_API_KEY: "k" }, "t", null);
    expect(r.title).toBe("t");
    expect(JSON.parse(f.mock.calls[0][1].body).generationConfig.thinkingConfig).toEqual({ thinkingLevel: "minimal" });
    expect(JSON.parse(f.mock.calls[1][1].body).generationConfig.thinkingConfig).toBeUndefined();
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
  const add = (db, o) => db.raw.prepare("INSERT INTO items (chat_id,message_id,src_key,url,title,selected_tag,importance,status,created_at,depth,depth_rubric) VALUES (1,?,'k'||?,?,?,?,?,?,?,'短讀',3)").run(o.m, o.m, o.url ?? null, o.title, o.tag ?? "其他", o.imp ?? null, o.status, o.at ?? new Date().toISOString());
  it("無項目", async () => {
    const t = await buildDigest(makeDb());
    expect(t).toMatch(/^（[^）]{2,6}）/);
    expect(t).not.toContain("0 則");
    expect(t.endsWith("指令：/pending /save /remove /read /learn /weekly /help")).toBe(true);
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
    const id = await archiveToNotion({ NOTION_TOKEN: "n", NOTION_DATA_SOURCE_ID: "d" }, { title: "T", url: "https://u", one_liner: "S", selected_tag: "其他", importance: "高" });
    expect(id).toEqual({ id: "p1", url: null, dropped: [] });
    const body = JSON.parse(f.mock.calls[0][1].body);
    expect(body.parent).toEqual({ type: "data_source_id", data_source_id: "d" });
    expect(f.mock.calls[0][1].headers["Notion-Version"]).toBe("2026-12-01");
    expect(Object.keys(body.properties).sort()).toEqual(["平台", "摘要", "日期", "標題", "標籤", "狀態", "連結", "重要度"].sort());
    expect(body.properties.平台.select.name).toBe("其他");
    expect(body.properties.摘要.rich_text[0].text.content).toBe("S");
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
  it("內文區塊：重點／清單／注意事項／截斷警示，長文切 2000 字", () => {
    const item = { is_truncated: 1, key_points: JSON.stringify(["a", "b"]), list_items: JSON.stringify(["x", "y"]), cautions: JSON.stringify(["c"]) };
    const b = buildChildren(item);
    expect(b.map((x) => x.type)).toEqual(["paragraph", "heading_2", "bulleted_list_item", "bulleted_list_item", "heading_2", "numbered_list_item", "numbered_list_item", "heading_2", "bulleted_list_item"]);
    expect(b[0].paragraph.rich_text[0].text.content).toContain("原文被截斷");
    const long = buildChildren({ key_points: JSON.stringify(["字".repeat(4500)]) });
    expect(long[1].bulleted_list_item.rich_text).toHaveLength(3);
    expect(long[1].bulleted_list_item.rich_text.every((t) => t.text.content.length <= 2000)).toBe(true);
    expect(buildChildren({ list_items: JSON.stringify(Array(150).fill("i")) }).length).toBeLessThanOrEqual(100);
  });
  it("舊項目（無新欄位）不出錯、不寫空區塊", () => {
    expect(buildChildren({ summary: "l1\nl2" }).map((x) => x.type)).toEqual(["heading_2", "bulleted_list_item", "bulleted_list_item"]);
    expect(buildChildren({})).toEqual([]);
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
