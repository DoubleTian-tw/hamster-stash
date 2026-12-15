import { describe, it, expect, vi, afterEach } from "vitest";
import { handleUpdate } from "../src/handler.js";
import { runScheduled } from "../src/scheduled.js";
import { buildDigest } from "../src/digest.js";
import { normalize, classifyDepth, composeDepthInput, GeminiError, SCHEMA, SYS, RUBRIC } from "../src/gemini.js";
import { CARE_LIST, careListText } from "../src/profile.js";
import { archiveToNotion, notionDepthSupported, notionCheck } from "../src/notion.js";
import { keyboard, formatReading } from "../src/telegram.js";
import { MENU_COMMANDS } from "../src/commands.js";
import * as dbm from "../src/db.js";
import { makeDb, makeDeps, ENV, msg, R, spyEdit } from "./helpers.js";
import wrangler from "../wrangler.jsonc?raw";

afterEach(() => vi.unstubAllGlobals());

let n = 0;
function add(db, o = {}) {
  n++;
  db.raw.prepare("INSERT INTO items (chat_id,message_id,src_key,url,original_url,title,one_liner,key_points,list_items,cautions,selected_tag,importance,platform,status,notion_page_id,created_at,depth,in_progress_at,raw_text,depth_rubric) VALUES (42,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(n, "d" + n, `https://x.y/${n}`, `https://x.y/${n}`, o.title ?? `標題${n}`, "一句話", JSON.stringify(["p1", "p2"]), JSON.stringify(o.li ?? []), "[]", "AI 新聞", o.imp ?? "中", "IG", o.status ?? "已歸檔", o.page ?? `pg${n}-x`, o.at ?? `2026-01-0${(n % 9) + 1}T00:00:00Z`, o.depth ?? null, o.prog ?? null, o.raw ?? "原文", o.rubric === undefined ? (o.depth ? 3 : null) : o.rubric);
  return db.raw.prepare("SELECT id FROM items WHERE src_key=?").get("d" + n).id;
}
const row = (db, id) => db.raw.prepare("SELECT * FROM items WHERE id=?").get(id);
const events = (db, type) => db.raw.prepare("SELECT * FROM events WHERE type=? ORDER BY id").all(type);
const cb = (data, mid = 500) => ({ callback_query: { id: "c1", from: { id: 42 }, data, message: { message_id: mid, chat: { id: 42 } } } });
const setup = (over) => {
  const db = makeDb(), d = makeDeps(over);
  d.answers = []; d.tg.answerCallback = async (_i, t) => d.answers.push(t);
  d.edits = []; spyEdit(d, async (c, m, t, kb) => d.edits.push({ m, t, kb }));
  d.marks = []; d.tg.editReplyMarkup = async (c, m, kb) => d.marks.push({ m, kb });
  return { db, d };
};
const send = (db, d, u) => handleUpdate(u, ENV(db), d);
const btns = (m) => m.extra.reply_markup.inline_keyboard.flat();
const DEEP_CRON = "30 12 * * TUE,THU";

const J = (o = {}) => ({ content_type: "新聞資訊", hands_on_minutes: 0, level_override: null, importance: "中", importance_reason: "理由", ...o });

describe("Gemini：內容類型、重要度、時長覆寫", () => {
  it("摘要 schema：content_type／hands_on_minutes／importance／importance_reason 必填，level_override 選填，不再有 depth", () => {
    for (const k of ["content_type", "hands_on_minutes", "importance", "importance_reason"]) expect(SCHEMA.required).toContain(k);
    expect(SCHEMA.required).not.toContain("level_override"); expect(SCHEMA.required).not.toContain("depth");
    expect(SCHEMA.properties.content_type.enum).toEqual(["新聞資訊", "資源清單", "工具教學", "工具介紹", "概念課程", "觀點心得"]);
    expect(SCHEMA.properties.level_override.enum).toEqual(["短讀", "中讀", "長讀"]);
    expect(SCHEMA.properties.importance.enum).toEqual(["高", "中", "低"]);
  });
  it("normalize：不合法的值退回預設；只有工具教學保留動手分鐘；level_override 只收三級", () => {
    const base = { title: "t", one_liner: "o", tags: ["其他", "AI 新聞"] };
    expect(normalize({ ...base, content_type: "工具教學", hands_on_minutes: 25.4, importance: "高", importance_reason: "對應專案", level_override: "長讀" })).toMatchObject({ content_type: "工具教學", hands_on_minutes: 25, importance: "高", importance_reason: "對應專案", level_override: "長讀" });
    expect(normalize({ ...base, content_type: "工具介紹", hands_on_minutes: 30 }).hands_on_minutes).toBe(0); // 工具介紹不算動手時間
    expect(normalize({ ...base, content_type: "亂寫", importance: "超高", level_override: "快讀" })).toMatchObject({ content_type: "新聞資訊", importance: "中", level_override: null });
    expect(normalize(base)).toMatchObject({ content_type: "新聞資訊", hands_on_minutes: 0, importance: "中", importance_reason: "", level_override: null });
    expect(normalize({ ...base, importance_reason: "免費免費的課程" }).importance_reason).toBe("免費的課程");
  });
  const geminiRes = (o) => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(o ?? { nope: 1 }) }] } }] }) });
  it("classifyDepth：單次精簡呼叫（原文只節錄），回傳內容類型、動手分鐘、等級覆寫與重要度", async () => {
    const f = vi.fn(async () => geminiRes({ content_type: "概念課程", hands_on_minutes: 0, level_override: "長讀", importance: "高", importance_reason: "AI 課程" })); vi.stubGlobal("fetch", f);
    const r = await classifyDepth({ GEMINI_API_KEY: "k" }, { title: "T", one_liner: "O", list_items: JSON.stringify(["a", "b"]), raw_text: "x".repeat(5000) }, { sleep: async () => {} });
    expect(r).toEqual({ content_type: "概念課程", hands_on_minutes: 0, level_override: "長讀", importance: "高", importance_reason: "AI 課程" });
    expect(f).toHaveBeenCalledTimes(1);
    const body = JSON.parse(f.mock.calls[0][1].body);
    expect(body.generationConfig.responseJsonSchema.required).toEqual(["content_type", "hands_on_minutes", "importance", "importance_reason"]);
    expect(body.contents[0].parts[0].text.length).toBeLessThan(2500); // 原文只節錄
  });
  it("classifyDepth：503 與 429 各重試 1 次；解析失敗與 402 不重試", async () => {
    const seq = (...rs) => { const q = [...rs]; return vi.fn(async () => q.shift()); };
    let f = seq({ ok: false, status: 503 }, geminiRes(J({ importance: "低" }))); vi.stubGlobal("fetch", f);
    const sleep = vi.fn(async () => {});
    expect((await classifyDepth({}, {}, { sleep })).importance).toBe("低");
    expect(f).toHaveBeenCalledTimes(2); expect(sleep).toHaveBeenCalledWith(2000);
    f = seq(geminiRes(null)); vi.stubGlobal("fetch", f);
    await expect(classifyDepth({}, {}, { sleep })).rejects.toMatchObject({ kind: "parse" });
    expect(f).toHaveBeenCalledTimes(1);
    f = seq({ ok: false, status: 402 }); vi.stubGlobal("fetch", f);
    await expect(classifyDepth({}, {}, { sleep })).rejects.toBeInstanceOf(GeminiError);
    expect(f).toHaveBeenCalledTimes(1);
  });
  it("composeDepthInput：含清單項數與原文長度", () => {
    const t = composeDepthInput({ title: "T", list_items: JSON.stringify(["a", "b", "c"]), raw_text: "abcd" });
    expect(t).toContain("清單／步驟項數：3");
    expect(t).toContain("原文長度：4 字");
  });
});
describe("確認卡：預選、三選一時長、按「收下」才歸檔", () => {
  it("原文完整：分鐘由程式依類型＋字數算；標籤、重要度、時長都預選，卡片顯示分鐘與重要度理由", async () => {
    const raw = "字".repeat(2400); // 6 分鐘 → 中讀
    const { db, d } = setup({ fetchPage: async () => ({ ok: true, title: "t", body: raw }), summarize: async () => R({ importance: "高", importance_reason: "對應求職面試準備" }) });
    await send(db, d, msg("看這個 https://example.com/post"));
    const it = db.raw.prepare("SELECT * FROM items").get();
    expect(it).toMatchObject({ depth: "中讀", est_minutes: 6, importance: "高", importance_reason: "對應求職面試準備", content_type: "新聞資訊", depth_rubric: 3, selected_tag: "AI 新聞" });
    expect(d.sent[0].text).toContain("⏱ 約 6 分鐘・⏱中讀｜重要度：高 (對應求職面試準備)");
    expect(btns(d.sent[0]).filter((b) => b.callback_data.startsWith(`dp:${it.id}:`)).map((b) => b.text)).toEqual(["⚡短讀", "✅ ⏱中讀", "📖長讀"]);
  });
  it("原文被截斷：用 level_override，分鐘取該級中位數（長讀 30 分鐘）", async () => {
    const { db, d } = setup({ summarize: async () => R({ content_type: "概念課程", level_override: "長讀", is_truncated: true }) });
    await send(db, d, msg("看這個 https://example.com/course"));
    expect(db.raw.prepare("SELECT depth, est_minutes FROM items").get()).toEqual({ depth: "長讀", est_minutes: 30 });
    expect(d.sent[0].text).toContain("約 30 分鐘・📖長讀");
  });
  it("三選一：點了只暫存（D1、按鈕與內文重畫），記 depth_changed(manual)，不歸檔；按「收下」歸檔並帶時長給 Notion", async () => {
    const archive = vi.fn(async () => ({ id: "pid", url: "u" }));
    const { db, d } = setup({ archive });
    await send(db, d, msg("看這個 https://example.com/a"));
    const id = db.raw.prepare("SELECT id FROM items").get().id;
    d.marks.length = 0;
    await send(db, d, cb(`dp:${id}:m`, 101));
    expect(row(db, id)).toMatchObject({ depth: "中讀", est_minutes: 10, status: "待確認" });
    expect(d.marks.at(-1).kb.inline_keyboard.flat().find((b) => b.callback_data === `dp:${id}:m`).text).toContain("✅");
    await send(db, d, cb(`dp:${id}:m`, 101)); // 再點同一顆：不重複記事件
    expect(events(db, "depth_changed").map((e) => e.source)).toEqual(["manual"]);
    await send(db, d, cb(`ok:${id}`, 101));
    expect(archive).toHaveBeenCalledTimes(1);
    expect(archive.mock.calls[0][1]).toMatchObject({ depth: "中讀" });
    expect(row(db, id).status).toBe("已歸檔");
    expect(d.sent.at(-1).text).toContain("時長：⏱ 約 10 分鐘・⏱中讀");
  });
  it("舊卡（bot_message_id 不符）的時長按鈕與收下都失效", async () => {
    const { db, d } = setup({ summarize: async () => R({ level_override: "長讀" }) });
    await send(db, d, msg("看這個 https://example.com/a"));
    const id = db.raw.prepare("SELECT id FROM items").get().id;
    await send(db, d, cb(`dp:${id}:s`, 999));
    expect(row(db, id).depth).toBe("長讀");
    expect(d.answers.at(-1)).toContain("已更新");
    await send(db, d, cb(`ok:${id}`, 999));
    expect(row(db, id).status).toBe("待確認");
  });
  it("尚未分類的舊卡（depth 為空）：三顆都沒打勾", () => {
    const kb = keyboard({ id: 1, candidate_tags: "[]", depth: null }, ["A"]);
    expect(kb.inline_keyboard.flat().filter((b) => b.callback_data.startsWith("dp:1:")).map((b) => b.text)).toEqual(["⚡短讀", "⏱中讀", "📖長讀"]);
  });
});
describe("Notion「消化方式」欄位：有才寫、沒有就略過", () => {
  const env = { NOTION_TOKEN: "n", NOTION_DATA_SOURCE_ID: "ds" };
  const item = { title: "T", url: "https://u", one_liner: "S", selected_tag: "其他", importance: "高", depth: "長讀" };
  const DEPTH_PROP = { 消化方式: { type: "select", select: { options: ["短讀", "中讀", "長讀"].map((name) => ({ name })) } } };
  const stub = (props) => {
    const calls = [];
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      calls.push({ url, method: init.method, body: init.body && JSON.parse(init.body) });
      if (init.method === "GET") return { ok: true, status: 200, json: async () => ({ properties: props }) };
      return { ok: true, status: 200, json: async () => ({ id: "pid", url: "u" }) };
    }));
    return calls;
  };
  it("資料庫有 select 欄位且三個選項齊全 → 寫入；沒有 → 不帶該屬性（不改資料庫結構、不 PATCH schema）", async () => {
    let calls = stub(DEPTH_PROP);
    await archiveToNotion(env, item);
    expect(calls.find((c) => c.method === "POST").body.properties.消化方式).toEqual({ select: { name: "長讀" } });
    calls = stub({ 標題: { type: "title" } });
    await archiveToNotion(env, item);
    expect(calls.find((c) => c.method === "POST").body.properties.消化方式).toBeUndefined();
    expect(calls.every((c) => c.method === "GET" || c.url.endsWith("/pages"))).toBe(true);
  });
  it("選項還是舊的（快讀／深讀）或缺任何一個 → 視為沒有，不寫（避免 Notion 自動長出選項）；齊全才寫", async () => {
    stub({ 消化方式: { type: "select", select: { options: [{ name: "快讀" }, { name: "深讀" }] } } });
    expect(await notionDepthSupported(env)).toBe(false);
    stub({ 消化方式: { type: "select", select: { options: [{ name: "短讀" }, { name: "中讀" }] } } });
    expect(await notionDepthSupported(env)).toBe(false);
    stub({ 消化方式: { type: "select" } });
    expect(await notionDepthSupported(env)).toBe(false);
    stub(DEPTH_PROP);
    expect(await notionDepthSupported(env)).toBe(true);
    const calls = stub({ 消化方式: { type: "select", select: { options: [{ name: "快讀" }, { name: "深讀" }] } } });
    await archiveToNotion(env, item);
    expect(calls.find((c) => c.method === "POST").body.properties.消化方式).toBeUndefined();
  });
  it("欄位型別不是 select、或查 schema 失敗 → 視為沒有", async () => {
    stub({ 消化方式: { type: "rich_text" } });
    expect(await notionDepthSupported(env)).toBe(false);
    vi.stubGlobal("fetch", async () => { throw new Error("net"); });
    expect(await notionDepthSupported(env)).toBe(false);
  });
});

describe("每日推播：只推短讀", () => {
  it("中讀、長讀不進每日 3 則；尚未分類（depth 空、舊快讀／深讀、準則版本 <3）一律排除；進行中的也不推", async () => {
    const { db, d } = setup();
    const s1 = add(db, { imp: "低", depth: "短讀" }), s2 = add(db, { imp: "中", depth: "短讀" });
    add(db, { imp: "高", depth: "中讀" }); add(db, { imp: "高", depth: "長讀" }); add(db, { imp: "高", depth: "長讀", prog: "2026-02-01T00:00:00Z" });
    add(db, { imp: "高" }); // depth 空
    add(db, { imp: "高", depth: "快讀", rubric: 2 }); add(db, { imp: "高", depth: "深讀", rubric: 2 }); // 舊值
    add(db, { imp: "高", depth: "短讀", rubric: 2 }); // 版本太舊
    await runScheduled({ cron: "0 0 * * *" }, ENV(db), d);
    expect(d.sent).toHaveLength(1);
    const ids = btns(d.sent[0]).map((b) => b.callback_data).filter((c) => c.startsWith("sk:")).map((c) => Number(c.slice(3)));
    expect(ids).toEqual([s2, s1]);
  });
  it("只有中讀／長讀／未分類：每日不發訊息", async () => {
    const { db, d } = setup();
    add(db, { depth: "中讀" }); add(db, { depth: "長讀" }); add(db, {}); add(db, { depth: "快讀", rubric: 2 });
    await runScheduled({ cron: "0 0 * * *" }, ENV(db), d);
    expect(d.sent).toHaveLength(0);
  });
  it("推播卡每則顯示分鐘與重要度理由", async () => {
    const { db, d } = setup();
    const id = add(db, { depth: "短讀", imp: "高" });
    db.raw.prepare("UPDATE items SET est_minutes=3, importance_reason='對應求職面試準備' WHERE id=?").run(id);
    await runScheduled({ cron: "0 0 * * *" }, ENV(db), d);
    expect(d.sent[0].text).toContain("⏱ 約 3 分鐘・⚡短讀｜重要度：高 (對應求職面試準備)");
  });
});
describe("深讀時段", () => {
  it("cron 設定：免費方案 5 個上限內共 4 個，含深讀兩組", () => {
    for (const c of ["0 0 * * *", "0 1 * * SUN", DEEP_CRON, "0 2 * * SAT"]) expect(wrangler).toContain(`"${c}"`);
    expect((wrangler.match(/"[0-9*/, ]+ [^"]+"/g) || []).length).toBe(4);
  });
  it("一則訊息：上次挑的在最上面（最多 2 則），下面分「中讀」「長讀」兩區、各最多 5 則（重要度高→收藏最早），每則一顆標題按鈕、顯示分鐘與重要度", async () => {
    const { db, d } = setup();
    const p1 = add(db, { depth: "長讀", imp: "低", prog: "2026-02-01T00:00:00Z", title: "進行甲" });
    const mids = [];
    for (const [t, imp, at] of [["中低舊", "低", "2025-01-01"], ["中中舊", "中", "2025-02-01"], ["中高二", "高", "2025-03-01"], ["中高一", "高", "2025-01-01"], ["中中新", "中", "2026-01-01"], ["中第六", "低", "2026-06-01"]]) mids.push(add(db, { depth: "中讀", imp, at: `${at}T00:00:00Z`, title: t }));
    const longs = [];
    for (const [t, imp, at] of [["長低", "低", "2025-01-01"], ["長高", "高", "2025-02-01"]]) longs.push(add(db, { depth: "長讀", imp, at: `${at}T00:00:00Z`, title: t }));
    add(db, { depth: "短讀", title: "短讀不列" }); add(db, { title: "未分類不列" });
    db.raw.prepare("UPDATE items SET est_minutes=9, importance_reason='理由XYZ' WHERE title='中高一'").run();
    await runScheduled({ cron: DEEP_CRON }, ENV(db), d);
    expect(d.sent).toHaveLength(1);
    const t = d.sent[0].text;
    expect(t.indexOf("上次挑的")).toBeLessThan(t.indexOf("進行甲"));
    expect(t.indexOf("進行甲")).toBeLessThan(t.indexOf("⏱ 中讀"));
    expect(t.indexOf("⏱ 中讀")).toBeLessThan(t.indexOf("中高一"));
    expect(t.indexOf("中高一")).toBeLessThan(t.indexOf("📖 長讀"));
    expect(t.indexOf("📖 長讀")).toBeLessThan(t.indexOf("長高"));
    expect(t).toContain("⏱ 約 9 分鐘・⏱中讀｜重要度：高 (理由XYZ)");
    expect(btns(d.sent[0]).map((b) => b.callback_data)).toEqual([p1, mids[3], mids[2], mids[1], mids[4], mids[0], longs[1], longs[0]].map((id) => `dv:${id}`));
    expect(t).not.toContain("中第六"); expect(t).not.toContain("短讀不列"); expect(t).not.toContain("未分類不列"); // 各區最多 5 則；其他不列
    expect(d.sent[0].extra.reply_markup.inline_keyboard.every((r) => r.length === 1)).toBe(true);
  });
  it("週六 cron 同樣觸發；沒有候選也沒有進行中 → 不發訊息", async () => {
    const { db, d } = setup();
    add(db, { depth: "短讀" }); add(db, { depth: "深讀", rubric: 2 }); add(db, { depth: "中讀", rubric: 2 });
    await runScheduled({ cron: "30 12 * * TUE,THU" }, ENV(db), d);
    await runScheduled({ cron: "0 2 * * SAT" }, ENV(db), d);
    expect(d.sent).toHaveLength(0);
    add(db, { depth: "長讀" });
    await runScheduled({ cron: "0 2 * * SAT" }, ENV(db), d);
    expect(d.sent).toHaveLength(1);
  });
  it("中讀和長讀各自輪替，未出現的低重要度先於上次出現的高重要度", async () => {
    const { db, d } = setup();
    const inProgress = add(db, { depth: "中讀", prog: "2026-02-01T00:00:00Z" });
    const high = ["中讀", "長讀"].flatMap((depth) => Array.from({ length: 5 }, () => add(db, { depth, imp: "高", at: "2026-02-01T00:00:00Z" })));
    const mid = add(db, { depth: "中讀", imp: "低" });
    const long = add(db, { depth: "長讀", imp: "低" });
    await runScheduled({ cron: DEEP_CRON }, ENV(db), d);
    expect(btns(d.sent[0]).map((b) => b.callback_data)).toEqual([inProgress, ...high].map((id) => `dv:${id}`));
    for (const id of high) expect(row(db, id).last_deep_shown_at).toBeTruthy();
    for (const id of [inProgress, mid, long]) expect(row(db, id).last_deep_shown_at).toBeNull();

    await runScheduled({ cron: "0 2 * * SAT" }, ENV(db), d);
    const second = btns(d.sent[1]).map((b) => b.callback_data);
    expect(second[1]).toBe(`dv:${mid}`);
    expect(second[6]).toBe(`dv:${long}`);
    expect(second).not.toContain(`dv:${high[4]}`);
    expect(second).not.toContain(`dv:${high[9]}`);
    expect(row(db, mid).last_deep_shown_at).toBeTruthy();
    expect(row(db, long).last_deep_shown_at).toBeTruthy();
  });
  it("Telegram 傳送失敗時不記深讀候選的出現時間", async () => {
    const { db, d } = setup();
    const id = add(db, { depth: "中讀" });
    d.tg.sendMessage = async () => { throw new Error("telegram unavailable"); };
    await expect(runScheduled({ cron: DEEP_CRON }, ENV(db), d)).rejects.toThrow("telegram unavailable");
    expect(row(db, id).last_deep_shown_at).toBeNull();
  });
  it("只有進行中沒有候選：仍發訊息", async () => {
    const { db, d } = setup();
    add(db, { depth: "長讀", prog: "2026-02-01T00:00:00Z" });
    await runScheduled({ cron: DEEP_CRON }, ENV(db), d);
    expect(d.sent).toHaveLength(1);
  });
  it("點標題：設 in_progress_at、記 picked(deep)、展開完整導讀卡（三顆按鈕＋原文連結）", async () => {
    const { db, d } = setup();
    const id = add(db, { depth: "長讀", li: ["步驟一", "步驟二"] });
    await send(db, d, cb(`dv:${id}`));
    expect(row(db, id).in_progress_at).toBeTruthy();
    expect(events(db, "picked").map((e) => [e.item_id, e.source])).toEqual([[id, "deep"]]);
    const card = d.sent[0];
    expect(card.text).toContain("步驟一"); expect(card.text).toContain("🚧 進行中");
    const kb = card.extra.reply_markup.inline_keyboard;
    expect(kb[0].map((b) => b.callback_data)).toEqual([`rd:${id}:p`, `rr:${id}:p`, `sd:${id}`]);
    expect(kb.flat().some((b) => b.url === `https://x.y/${n}`)).toBe(true);
  });
  it("點進行中的項目只重開導讀卡，不重複記 picked、不改挑選時間", async () => {
    const { db, d } = setup();
    const id = add(db, { depth: "長讀", prog: "2026-02-01T00:00:00Z" });
    await send(db, d, cb(`dv:${id}`));
    expect(d.sent).toHaveLength(1);
    expect(row(db, id).in_progress_at).toBe("2026-02-01T00:00:00Z");
    expect(events(db, "picked")).toHaveLength(0);
  });
  it("進行中已有 2 則：不能再挑新的，提示先替舊的決定去向；舊的標題按鈕仍可打開", async () => {
    const { db, d } = setup();
    const a = add(db, { depth: "長讀", prog: "2026-02-01T00:00:00Z", title: "舊甲" }), b = add(db, { depth: "長讀", prog: "2026-02-02T00:00:00Z", title: "舊乙" });
    const fresh = add(db, { depth: "長讀" });
    await send(db, d, cb(`dv:${fresh}`));
    expect(row(db, fresh).in_progress_at).toBeNull();
    expect(events(db, "picked")).toHaveLength(0);
    expect(d.answers.at(-1)).toContain("先替舊的決定去向");
    expect(d.sent[0].text).toContain("舊甲");
    expect(btns(d.sent[0]).map((x) => x.callback_data)).toEqual([`dv:${a}`, `dv:${b}`]);
  });
  it("看完了／放生清掉進行中、記事件 source=deep；下次再說保留進行中並記 snoozed(deep)", async () => {
    const { db, d } = setup();
    const a = add(db, { depth: "長讀", prog: "2026-02-01T00:00:00Z" }), b = add(db, { depth: "長讀", prog: "2026-02-02T00:00:00Z" }), c = add(db, { depth: "長讀", prog: "2026-02-03T00:00:00Z" });
    await send(db, d, cb(`rd:${a}:p`));
    expect(row(db, a)).toMatchObject({ status: "閱讀完畢", in_progress_at: null });
    await send(db, d, cb(`rr:${b}:p`));
    expect(row(db, b)).toMatchObject({ status: "已放生", in_progress_at: null });
    await send(db, d, cb(`sd:${c}`));
    expect(row(db, c)).toMatchObject({ status: "已歸檔", in_progress_at: "2026-02-03T00:00:00Z" });
    expect(events(db, "done")[0].source).toBe("deep");
    expect(events(db, "released")[0].source).toBe("deep");
    expect(events(db, "snoozed")[0].source).toBe("deep");
    // 空出名額後可以再挑
    const fresh = add(db, { depth: "長讀" });
    await send(db, d, cb(`dv:${fresh}`));
    expect(row(db, fresh).in_progress_at).toBeTruthy();
  });
  it("深讀項目被 Notion 同步改為閱讀完畢／放生時，一併清掉進行中", async () => {
    const db = makeDb();
    const a = add(db, { depth: "長讀", prog: "2026-02-01T00:00:00Z", page: "aaaa" }), keep = add(db, { page: "bbbb" });
    await dbm.applyNotionStates(db, new Map([["aaaa", "閱讀完畢"], ["bbbb", "已歸檔"]]));
    expect(row(db, a).in_progress_at).toBeNull();
    expect(row(db, keep).status).toBe("已歸檔");
  });
});

describe("/read：短讀／中讀／長讀／已放生", () => {
  it("第一層四個入口帶數量；尚未分類的不計入，另提示用 /sort all", async () => {
    const { db, d } = setup();
    add(db, { depth: "短讀" }); add(db, { depth: "短讀" }); add(db, { depth: "中讀" }); add(db, { depth: "長讀" }); add(db, { status: "已放生" });
    add(db, {}); add(db, { depth: "快讀", rubric: 2 });
    await send(db, d, msg("/read"));
    expect(btns(d.sent[0]).map((b) => [b.text, b.callback_data])).toEqual([["⚡ 短讀 (2)", "rt:s"], ["⏱ 中讀 (1)", "rt:m"], ["📖 長讀 (1)", "rt:l"], ["🫳 已放生 (1)", "rx"]]);
    expect(d.sent[0].text).toContain("還有 2 則舊收藏還沒分類"); expect(d.sent[0].text).toContain("/sort all");
  });
  it("長讀 → 重要度 → 清單只列長讀（進行中標 🚧）→ 點標題的導讀卡有「設為進行中」與編輯按鈕", async () => {
    const { db, d } = setup();
    const dp = add(db, { depth: "長讀", imp: "高", title: "長讀高", prog: "2026-02-01T00:00:00Z" }), dq = add(db, { depth: "長讀", imp: "高", title: "長讀高二" });
    add(db, { depth: "短讀", imp: "高", title: "短讀高" }); add(db, { depth: "中讀", imp: "高", title: "中讀高" });
    await send(db, d, msg("/read"));
    const m = d.sent[0];
    await send(db, d, cb("rt:l", m.message_id));
    expect(m.extra.reply_markup.inline_keyboard[0].map((b) => b.text)).toEqual(["高 (2)", "中 (0)", "低 (0)"]);
    await send(db, d, cb("rl:l:高", m.message_id));
    expect(m.text).toContain("🚧 長讀高"); expect(m.text).not.toContain("短讀高"); expect(m.text).not.toContain("中讀高");
    await send(db, d, cb(btns(m).find((b) => b.text === "長讀高二").callback_data, m.message_id));
    const kb = btns(m).map((b) => b.text);
    expect(kb).toEqual(expect.arrayContaining(["✅ 看完了", "📌 設為進行中", "✏️ 編輯", "⏭ 下次再說"]));
    expect(m.text).toContain(row(db, dq).title);
    expect(dp).toBeGreaterThan(0);
  });
  it("中讀入口只列中讀；舊版卡片 callback（rl:高、rt:q、rt:d）仍可用，分別當作短讀、短讀、長讀", async () => {
    const { db, d } = setup();
    add(db, { depth: "短讀", imp: "高", title: "短讀高" }); add(db, { depth: "中讀", imp: "高", title: "中讀高" }); add(db, { depth: "長讀", imp: "高", title: "長讀高" });
    await send(db, d, cb("rl:m:高"));
    expect(d.edits.at(-1).t).toContain("中讀高"); expect(d.edits.at(-1).t).not.toContain("短讀高"); expect(d.edits.at(-1).t).not.toContain("長讀高");
    await send(db, d, cb("rl:高"));
    expect(d.edits.at(-1).t).toContain("短讀高");
    await send(db, d, cb("rl:d:高"));
    expect(d.edits.at(-1).t).toContain("長讀高");
    await send(db, d, cb("rt:q"));
    expect(d.edits.at(-1).t).toContain("⚡短讀");
  });
  it("從 /read 把中讀、長讀挑成進行中：記 picked(read)；第三則被擋；重按不重複記", async () => {
    const { db, d } = setup();
    const [a, b, c] = [add(db, { depth: "長讀" }), add(db, { depth: "中讀" }), add(db, { depth: "長讀" })];
    await send(db, d, cb(`ip:${a}`)); await send(db, d, cb(`ip:${a}`)); await send(db, d, cb(`ip:${b}`));
    expect(events(db, "picked").map((e) => [e.item_id, e.source])).toEqual([[a, "read"], [b, "read"]]);
    await send(db, d, cb(`ip:${c}`));
    expect(row(db, c).in_progress_at).toBeNull();
    expect(d.answers.at(-1)).toContain("先替舊的決定去向");
  });
  it("短讀項目不能設為進行中；短讀的導讀卡沒有「設為進行中」", async () => {
    const { db, d } = setup();
    const id = add(db, { depth: "短讀" });
    await send(db, d, cb(`ip:${id}`));
    expect(row(db, id).in_progress_at).toBeNull();
    await send(db, d, cb(`rv:${id}`));
    expect(btns(d.sent[0]).some((b) => b.callback_data === `ip:${id}`)).toBe(false);
  });
  it("formatReading：顯示時長（分鐘與等級）與重要度理由；尚未分類提示", () => {
    const t = formatReading({ title: "T", depth: "長讀", est_minutes: 42, importance: "高", importance_reason: "對應求職面試準備" });
    expect(t).toContain("⏱ 約 42 分鐘・📖長讀｜重要度：高 (對應求職面試準備)");
    expect(formatReading({ title: "T", importance: "中" })).toContain("尚未分類時長｜重要度：中");
    expect(formatReading({ title: "T", depth: "快讀", importance: "中" })).toContain("尚未分類時長");
  });
});
describe("/sort", () => {
  it("不在指令選單／說明；非 owner 無效", async () => {
    expect(MENU_COMMANDS.some((c) => c.command === "sort")).toBe(false);
    const { db, d } = setup({ classifyDepth: vi.fn(async () => J()) });
    add(db, {});
    await handleUpdate({ message: { message_id: 1, from: { id: 7 }, chat: { id: 7 }, text: "/sort" } }, ENV(db), d);
    expect(d.sent).toHaveLength(0); expect(d.classifyDepth).not.toHaveBeenCalled();
  });
  it("只處理 depth 為空的已歸檔項目、逐則呼叫；寫類型、分鐘、等級、重要度與理由；回報各級則數與標題；記 summarize_call", async () => {
    const classifyDepth = vi.fn(async (_e, it) => it.title.startsWith("課") ? J({ content_type: "概念課程", level_override: "長讀", importance: "高", importance_reason: "AI 課程" }) : J({ importance: "中" }));
    const { db, d } = setup({ classifyDepth });
    const c1 = add(db, { title: "課程一", imp: "低" }), q1 = add(db, { title: "新聞一" }), q2 = add(db, { title: "新聞二" });
    const has = add(db, { title: "已標", depth: "短讀" }), read = add(db, { title: "已讀", status: "閱讀完畢" });
    await send(db, d, msg("/sort"));
    expect(classifyDepth).toHaveBeenCalledTimes(3);
    expect(row(db, c1)).toMatchObject({ depth: "長讀", est_minutes: 30, content_type: "概念課程", importance: "高", importance_reason: "AI 課程", importance_prev: "低", depth_rubric: 3 });
    expect([q1, q2].map((id) => row(db, id))).toMatchObject([{ depth: "短讀", est_minutes: 1, importance: "中", importance_prev: "中" }, { depth: "短讀" }]);
    expect(row(db, read).depth).toBeNull(); expect(row(db, has).est_minutes).toBeNull();
    expect(events(db, "summarize_call")).toHaveLength(3);
    const t = d.sent.at(-1).text;
    expect(t).toContain("⚡ 短讀 2 則、⏱ 中讀 0 則、📖 長讀 1 則；重要度有變動 1 則");
    expect(t).toContain("課程一［重要度 低→高］"); expect(t).toContain("新聞二");
    expect(t).toContain("✏️ 編輯"); expect(t).toContain("全部處理完了");
  });
  it("importance_prev 可還原：UPDATE importance = importance_prev 就回到重判前", async () => {
    const { db, d } = setup({ classifyDepth: async () => J({ importance: "高" }) });
    const a = add(db, { imp: "低" });
    await send(db, d, msg("/sort"));
    expect(row(db, a).importance).toBe("高");
    db.raw.prepare("UPDATE items SET importance=importance_prev WHERE importance_prev IS NOT NULL").run();
    expect(row(db, a).importance).toBe("低");
  });
  it("失敗的保留為空、可重跑；429 就停手不再打", async () => {
    let calls = 0;
    const classifyDepth = vi.fn(async () => { calls++; if (calls === 2) throw new GeminiError("parse"); return J(); });
    const { db, d } = setup({ classifyDepth });
    const ids = [add(db, {}), add(db, {}), add(db, {})];
    await send(db, d, msg("/sort"));
    expect(ids.map((id) => row(db, id).depth)).toEqual(["短讀", null, "短讀"]);
    expect(d.sent.at(-1).text).toContain("判斷失敗 1 則");
    d.classifyDepth.mockImplementation(async () => J({ level_override: "長讀" }));
    await send(db, d, msg("/sort"));
    expect(row(db, ids[1]).depth).toBe("長讀"); expect(d.classifyDepth).toHaveBeenCalledTimes(4);
    // 429
    const lim = vi.fn(async () => { throw Object.assign(new GeminiError("http", 429)); });
    const s2 = setup({ classifyDepth: lim });
    add(s2.db, {}); add(s2.db, {});
    await send(s2.db, s2.d, msg("/sort"));
    expect(lim).toHaveBeenCalledTimes(1);
  });
  it("單次上限：超過 12 則只處理前 12 則，並提示再執行一次", async () => {
    const classifyDepth = vi.fn(async () => J());
    const { db, d } = setup({ classifyDepth });
    for (let i = 0; i < 15; i++) add(db, {});
    await send(db, d, msg("/sort"));
    expect(classifyDepth).toHaveBeenCalledTimes(12);
    expect(d.sent.at(-1).text).toContain("還剩 3 則，需要再打一次 /sort");
    await send(db, d, msg("/sort"));
    expect(classifyDepth).toHaveBeenCalledTimes(15);
    await send(db, d, msg("/sort"));
    expect(d.sent.at(-1).text).toContain("沒有需要補標");
  });
  it("Notion：欄位檢查只做一次；有三級選項時，重要度（有變才寫）與消化方式一次 PATCH；選項還沒改好就只寫重要度", async () => {
    const supported = vi.fn(async () => true), setSelects = vi.fn(async () => {});
    const { db, d } = setup({ classifyDepth: async () => J({ importance: "高" }), depthSupported: supported, setSelects });
    add(db, { page: "p1", imp: "低" }); add(db, { page: "p2", imp: "高" });
    await send(db, d, msg("/sort"));
    expect(supported).toHaveBeenCalledTimes(1);
    expect(setSelects.mock.calls.map((c) => [c[1], c[2]])).toEqual([["p1", { 重要度: "高", 消化方式: "短讀" }], ["p2", { 消化方式: "短讀" }]]);
    const s2 = setup({ classifyDepth: async () => J({ importance: "高" }), depthSupported: async () => false, setSelects: vi.fn(async () => {}) });
    add(s2.db, { page: "p3", imp: "低" });
    await send(s2.db, s2.d, msg("/sort"));
    expect(s2.d.setSelects.mock.calls.map((c) => c[2])).toEqual([{ 重要度: "高" }]);
  });
});
describe("週日彙整", () => {
  const now = new Date();
  const ev = (db, id, type, source, at = now.toISOString()) => db.raw.prepare("INSERT INTO events (user_id,item_id,type,source,created_at) VALUES (42,?,?,?,?)").run(id, type, source, at);
  it("短讀有下文率只算短讀；中讀、長讀待讀數與進行中清單", async () => {
    const db = makeDb();
    const q1 = add(db, { depth: "短讀", at: now.toISOString(), status: "閱讀完畢" }), q2 = add(db, { depth: "短讀", at: now.toISOString() });
    const d1 = add(db, { depth: "長讀", at: now.toISOString(), status: "閱讀完畢" }), d2 = add(db, { depth: "長讀", title: "進行中那則", prog: now.toISOString() });
    add(db, { depth: "快讀", rubric: 2 }); // 尚未分類：不列入任何一級
    ev(db, q1, "done", "daily"); ev(db, d1, "done", "deep");
    const t = await buildDigest(db);
    expect(t).toContain("⚡ 短讀本週有下文率：50%（看完＋放生 1／新增 2）");
    expect(t).toContain("📖 深讀時段：中讀待讀 0 則、長讀待讀 1 則");
    expect(t).toContain("進行中：\n• 進行中那則");
    expect(t).toContain("待閱讀 3 則（比上週 +1）"); // 本週新增 3（d2 與舊項目建立時間較早）− done 2
    expect(d2).toBeGreaterThan(0); expect(q2).toBeGreaterThan(0);
  });
  it("深讀時段：有挑而且挑中項目都有下文的時段數", async () => {
    const db = makeDb();
    const day = (k) => new Date(now.getTime() - k * 86400000).toISOString();
    const a = add(db, { depth: "長讀" }), b = add(db, { depth: "長讀" }), c = add(db, { depth: "長讀" });
    ev(db, a, "picked", "deep", day(3)); ev(db, a, "done", "deep", day(2)); // 時段 1：有下文
    ev(db, b, "picked", "deep", day(1)); ev(db, c, "picked", "deep", day(1)); ev(db, b, "released", "deep", day(0)); // 時段 2：c 沒下文
    ev(db, c, "picked", "read", day(1)); // /read 挑的不算時段
    const s = await dbm.deepSessionStats(db, day(7), (dt) => dt.toISOString().slice(0, 10));
    expect(s).toEqual({ sessions: 2, followed: 1 });
    expect(await buildDigest(db)).toContain("本週有挑的時段 2 個，其中挑中的都有下文 1 個");
  });
  it("沒有深讀時：進行中顯示無", async () => {
    const db = makeDb();
    ev(db, 1, "done", "daily", now.toISOString()); // 有處理才是有進度的週（低能量週不列深讀區塊）
    const t = await buildDigest(db, now);
    expect(t).toContain("進行中：無"); expect(t).toContain("中讀待讀 0 則、長讀待讀 0 則");
  });
});

describe("判斷準則（SYS 與補標提示詞一致）", () => {
  const PHRASES = ["資源清單：課程目錄、書單、Awesome 系列、工具合集、學習網站介紹", "工具介紹", "不算動手時間", "level_override：只在原文抓不完整時才填", "時效性", "可行動", "長期價值", "資訊密度", "我的在乎清單", ...Object.values(CARE_LIST).flat()];
  it("主摘要與補標兩處都含同一份準則（內容類型、重要度通用規則、在乎清單），且沒有舊的快讀／深讀二分", async () => {
    let sys2;
    vi.stubGlobal("fetch", vi.fn(async (_u, init) => { sys2 = JSON.parse(init.body).systemInstruction.parts[0].text; return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(J()) }] } }] }) }; }));
    await classifyDepth({}, {}, { sleep: async () => {} });
    for (const p of PHRASES) { expect(SYS).toContain(p); expect(sys2).toContain(p); }
    expect(SYS).toContain(RUBRIC); expect(sys2).toContain(RUBRIC);
    for (const old of ["5 項以上", "快讀", "深讀", "還要再花 5 分鐘以上"]) { expect(SYS).not.toContain(old); expect(sys2).not.toContain(old); }
  });
  it("在乎清單放在 src/profile.js：高／中／低三級", () => {
    expect(CARE_LIST.高).toEqual(["求職面試準備", "正在做的專案（囤囤鼠、nomad）", "AI Agent 開發與工作流程"]);
    expect(CARE_LIST.中).toEqual(["AI 開發工具用法", "AI 概念與課程", "全端技術（TypeScript）", "產品與 UX 設計"]);
    expect(CARE_LIST.低).toEqual(["免費學習資源", "AI 產業新聞", "生產力與自我管理"]);
    expect(careListText()).toContain("高：求職面試準備");
  });
});
describe("/sort all", () => {
  const evt = (db, id, type) => db.raw.prepare("INSERT INTO events (user_id,item_id,type,source,created_at) VALUES (42,?,?,'manual',?)").run(id, type, new Date().toISOString());
  it("重判全部尚未分類（舊快讀／深讀、空值、準則 <3）的已歸檔項目；手改過的只補時長、重要度不動；一般 /sort 只管 depth 為空", async () => {
    const classifyDepth = vi.fn(async (_e, it) => it.title.startsWith("課") ? J({ content_type: "概念課程", level_override: "長讀", importance: "高", importance_reason: "新理由" }) : J({ importance: "低" }));
    const { db, d } = setup({ classifyDepth });
    const a = add(db, { title: "課程A", depth: "快讀", rubric: 2, imp: "中" }), b = add(db, { title: "新聞B", depth: "深讀", rubric: 2, prog: "2026-02-01T00:00:00Z", imp: "高" });
    const m1 = add(db, { title: "手動改深度", depth: "快讀", rubric: 2, imp: "中" }), m2 = add(db, { title: "手動改分類", depth: "快讀", rubric: 2, imp: "中" }), nul = add(db, { title: "課程空", imp: "低" });
    const done3 = add(db, { title: "已判過", depth: "短讀", imp: "中" });
    evt(db, m1, "depth_changed"); evt(db, m2, "edited");
    await send(db, d, msg("/sort"));
    expect(classifyDepth).toHaveBeenCalledTimes(1);
    expect(row(db, nul)).toMatchObject({ depth: "長讀", importance: "高" }); expect(row(db, a).depth).toBe("快讀");
    classifyDepth.mockClear();
    await send(db, d, msg("/sort all"));
    expect(classifyDepth.mock.calls.map((c) => c[1].title).sort()).toEqual(["手動改分類", "手動改深度", "新聞B", "課程A"]);
    expect(row(db, a)).toMatchObject({ depth: "長讀", est_minutes: 30, importance: "高", importance_reason: "新理由", importance_prev: "中" });
    expect(row(db, b)).toMatchObject({ depth: "短讀", in_progress_at: null, importance: "低", importance_prev: "高" });
    for (const m of [m1, m2]) expect(row(db, m)).toMatchObject({ importance: "中", importance_prev: null, depth_rubric: 3 });
    expect(row(db, m1).depth).toBe("短讀"); // 手改過的也補上新三級時長，不會掉到「尚未分類」從推播與 /read 消失
    expect(row(db, done3).est_minutes).toBeNull(); // 已是新準則，沒被動到
    const t = d.sent.at(-1).text;
    expect(t).toContain("2 則你手動改過，重要度沒動"); expect(t).toContain("［重要度 中→高］"); expect(t).toContain("全部處理完了");
    expect(t).toContain("重要度有變動 2 則");
    classifyDepth.mockClear();
    await send(db, d, msg("/sort all")); // 已判過就不會再判
    expect(classifyDepth).not.toHaveBeenCalled();
  });
  it("單次最多 12 則，完成訊息說還剩幾則、需再打 /sort all；續打處理剩下的", async () => {
    const classifyDepth = vi.fn(async () => J());
    const { db, d } = setup({ classifyDepth });
    for (let i = 0; i < 14; i++) add(db, { depth: "深讀", rubric: 2 });
    await send(db, d, msg("/sort all"));
    expect(classifyDepth).toHaveBeenCalledTimes(12);
    expect(d.sent.at(-1).text).toContain("還剩 2 則，需要再打一次 /sort all");
    await send(db, d, msg("/sort all"));
    expect(classifyDepth).toHaveBeenCalledTimes(14);
    expect(d.sent.at(-1).text).toContain("全部處理完了");
  });
  it("失敗的維持原狀（含舊重要度）、下次還會重判", async () => {
    let n2 = 0;
    const classifyDepth = vi.fn(async () => { if (++n2 === 1) throw new GeminiError("parse"); return J({ level_override: "長讀", importance: "高" }); });
    const { db, d } = setup({ classifyDepth });
    const x = add(db, { depth: "快讀", rubric: 2, imp: "低" }), y = add(db, { depth: "快讀", rubric: 2, imp: "低" });
    await send(db, d, msg("/sort all"));
    expect(row(db, x)).toMatchObject({ depth: "快讀", depth_rubric: 2, importance: "低", importance_prev: null }); expect(row(db, y)).toMatchObject({ depth: "長讀", importance: "高" });
    expect(d.sent.at(-1).text).toContain("判斷失敗 1 則"); expect(d.sent.at(-1).text).toContain("還剩 1 則");
    await send(db, d, msg("/sort all"));
    expect(row(db, x).depth).toBe("長讀");
  });
  it("Notion：重要度有變就同步、等級有變且 Notion 三級選項齊全才同步消化方式；手改過的只同步消化方式；Notion 失敗不影響 D1 並在訊息提示", async () => {
    const setSelects = vi.fn(async () => {});
    const { db, d } = setup({ classifyDepth: async () => J({ importance: "高", level_override: "中讀" }), depthSupported: async () => true, setSelects });
    add(db, { depth: "快讀", rubric: 2, page: "p1", imp: "低" });
    const man = add(db, { depth: "快讀", rubric: 2, page: "p2", imp: "低" }); db.raw.prepare("INSERT INTO events (user_id,item_id,type,source,created_at) VALUES (42,?,'edited','manual',?)").run(man, new Date().toISOString());
    add(db, { depth: "快讀", rubric: 2, page: "p3", imp: "高" });
    await send(db, d, msg("/sort all"));
    expect(setSelects.mock.calls.map((c) => [c[1], c[2]])).toEqual([["p1", { 重要度: "高", 消化方式: "中讀" }], ["p2", { 消化方式: "中讀" }], ["p3", { 消化方式: "中讀" }]]);
    const f = setup({ classifyDepth: async () => J({ importance: "高" }), depthSupported: async () => true, setSelects: async () => { throw Object.assign(new Error("x"), { status: 500 }); } });
    const id = add(f.db, { depth: "快讀", rubric: 2, page: "p9", imp: "低" });
    await send(f.db, f.d, msg("/sort all"));
    expect(row(f.db, id)).toMatchObject({ importance: "高", depth: "短讀" });
    expect(f.d.sent.at(-1).text).toContain("1 則沒能同步到 Notion");
  });
  it("/sort all 更新已封存的 Notion 頁面失敗時保留分類並清除頁面連結", async () => {
    const { db, d } = setup({
      classifyDepth: async () => J({ importance: "高", level_override: "中讀" }),
      setSelects: async () => { throw Object.assign(new Error("Cannot update an archived page."), { status: 400 }); },
    });
    const id = add(db, { depth: "快讀", rubric: 2, page: "p9", imp: "低" });
    await send(db, d, msg("/sort all"));
    expect(row(db, id)).toMatchObject({ importance: "高", depth: "中讀", notion_page_id: null, notion_url: null });
  });
  it("新摘要寫入的項目已是目前準則版本，/sort all 不會重判", async () => {
    const { db, d } = setup({ summarize: async () => R({ importance: "高" }), classifyDepth: vi.fn(async () => J()) });
    await send(db, d, msg("看這個 https://example.com/z"));
    const id = db.raw.prepare("SELECT id FROM items").get().id;
    await send(db, d, cb(`ok:${id}`, 101));
    await send(db, d, msg("/sort all"));
    expect(d.classifyDepth).not.toHaveBeenCalled();
  });
});
describe("單篇編輯（暫存 → 💾 儲存）", () => {
  const press = (db, d, data, mid = 700) => send(db, d, cb(data, mid));
  const st = (imp, tag, dep) => `${dep}${["高", "中", "低"].indexOf(imp)}${tag}`; // 例如 q0 + 3 → "q03"
  it("/read 導讀卡與深讀推播卡有編輯鈕；每日推播卡底部一列編輯鈕", async () => {
    const { db, d } = setup();
    const id = add(db, { depth: "長讀" });
    await press(db, d, `rv:${id}`);
    expect(btns(d.sent[0]).some((b) => b.callback_data === `ed:${id}:r`)).toBe(true);
    await press(db, d, `dv:${id}`);
    expect(btns(d.sent[1]).some((b) => b.callback_data === `ed:${id}:p`)).toBe(true);
    const q = add(db, { depth: "短讀" });
    await runScheduled({ cron: "0 0 * * *" }, ENV(db), d);
    expect(d.sent.at(-1).extra.reply_markup.inline_keyboard.at(-1).map((b) => b.callback_data)).toEqual([`ed:${q}:d`]);
  });
  it("面板：目前值打 ✅、有「💾 儲存」與「取消」；打開時不寫入任何資料", async () => {
    const { db, d } = setup();
    const id = add(db, { depth: "長讀", imp: "高" });
    await press(db, d, `ed:${id}:r`);
    const kb = d.edits.at(-1).kb.inline_keyboard;
    expect(kb[0].map((b) => b.text)).toEqual(["⚡短讀", "⏱中讀", "✅ 📖長讀"]);
    expect(kb[1].map((b) => b.text)).toEqual(["✅ 重要度 高", "重要度 中", "重要度 低"]);
    expect(kb.slice(2, 5).flat()).toHaveLength(5);
    expect(kb.at(-1).map((b) => b.text)).toEqual(["💾 儲存", "取消"]);
    expect(kb.flat().every((b) => b.callback_data.length <= 64)).toBe(true);
    expect(row(db, id).importance).toBe("高"); expect(d.sent).toHaveLength(0); expect(events(db, "edited")).toHaveLength(0);
  });
  it("選了只暫存：不呼叫 Notion、不改 D1、不記事件；面板標記更新並顯示尚未儲存的變更；暫存編碼在 callback 裡", async () => {
    const setSelects = vi.fn();
    const { db, d } = setup({ setSelects });
    const id = add(db, { imp: "低", depth: "短讀", page: "pg-1" });
    await press(db, d, `ed:${id}:r`);
    const pickImp = d.edits.at(-1).kb.inline_keyboard[1][0].callback_data; // 重要度 高
    await press(db, d, pickImp);
    expect(setSelects).not.toHaveBeenCalled(); expect(row(db, id).importance).toBe("低"); expect(events(db, "edited")).toHaveLength(0);
    const e1 = d.edits.at(-1);
    expect(e1.t).toContain("尚未儲存"); expect(e1.t).toContain("重要度 高");
    expect(e1.kb.inline_keyboard[1][0].text).toContain("✅");
    // 再暫存分類與消化方式（沿用前面已暫存的重要度）
    await press(db, d, e1.kb.inline_keyboard[2][0].callback_data); // 第一個分類 AI 新聞（與現值同）→ 無差異
    await press(db, d, d.edits.at(-1).kb.inline_keyboard[3][0].callback_data); // 技術文章…第 3 個 tag
    await press(db, d, d.edits.at(-1).kb.inline_keyboard[0][2].callback_data); // 長讀
    const last = d.edits.at(-1);
    expect(last.t).toContain("長讀"); expect(last.t).toContain("重要度 高");
    expect(last.kb.inline_keyboard.at(-1)[0].callback_data).toMatch(/^ev:\d+:r:l0\d$/);
    expect(row(db, id)).toMatchObject({ importance: "低", depth: "短讀" });
  });
  it("儲存：一次 PATCH Notion（只送有變動的屬性）→ 成功才一次寫 D1；一次儲存只記一筆 edited；回原卡片顯示新屬性", async () => {
    const setSelects = vi.fn(async () => {});
    const { db, d } = setup({ setSelects, depthSupported: async () => true, setDepth: vi.fn(async () => {}) });
    const id = add(db, { imp: "低", depth: "短讀", page: "pg-1" }); // tag 為 AI 新聞（序號 0）
    await press(db, d, `ev:${id}:r:l02`); // 深讀＋重要度高＋分類 工具與開源（序號 2）；tag 0→2 有變
    expect(setSelects).toHaveBeenCalledTimes(1);
    expect(setSelects).toHaveBeenCalledWith(expect.anything(), "pg-1", { 重要度: "高", 標籤: "工具與開源" });
    expect(row(db, id)).toMatchObject({ importance: "高", selected_tag: "工具與開源", depth: "長讀" });
    expect(events(db, "edited").map((e) => [e.item_id, e.source])).toEqual([[id, "read"]]);
    expect(events(db, "depth_changed")).toHaveLength(0);
    expect(d.edits.at(-1).t).toContain("📖長讀");
    expect(d.edits.at(-1).kb.inline_keyboard[0].map((b) => b.callback_data)).toEqual([`rd:${id}:r`, `rr:${id}:r`, `sb:高:${id}`]);
    expect(d.setDepth).toHaveBeenCalledWith(expect.anything(), "pg-1", "長讀");
  });
  it("只改重要度時 Notion 只收到「重要度」；只改消化方式不碰 Notion 的重要度／標籤並記 depth_changed", async () => {
    const setSelects = vi.fn(async () => {});
    const { db, d } = setup({ setSelects, depthSupported: async () => false, setDepth: vi.fn() });
    const id = add(db, { imp: "低", depth: "短讀", page: "pg-1" });
    await press(db, d, `ev:${id}:p:s00`);
    expect(setSelects).toHaveBeenCalledWith(expect.anything(), "pg-1", { 重要度: "高" });
    expect(events(db, "edited")[0].source).toBe("deep");
    await press(db, d, `ev:${id}:p:l00`);
    expect(setSelects).toHaveBeenCalledTimes(1);
    expect(row(db, id).depth).toBe("長讀"); expect(d.setDepth).not.toHaveBeenCalled();
    expect(events(db, "depth_changed")).toHaveLength(1);
  });
  it("Notion 失敗：D1 完全不變、不記事件、提示重試（含狀態碼與屬性名），面板保留（沒有被換掉）", async () => {
    const setSelects = vi.fn(async () => { throw Object.assign(new Error("x"), { status: 400, props: ["標籤"] }); });
    const { db, d } = setup({ setSelects });
    const id = add(db, { imp: "低", page: "pg-2" });
    await press(db, d, `ev:${id}:r:l13`);
    expect(row(db, id)).toMatchObject({ importance: "低", selected_tag: "AI 新聞", depth: null });
    expect(events(db, "edited")).toHaveLength(0); expect(events(db, "depth_changed")).toHaveLength(0);
    expect(d.answers.at(-1)).toContain("Notion 沒有更新成功");
    expect(d.sent.at(-1).text).toContain("400"); expect(d.sent.at(-1).text).toContain("標籤"); expect(d.sent.at(-1).text).toContain("還留在編輯面板");
    expect(d.edits).toHaveLength(0);
    setSelects.mockImplementation(async () => {});
    await press(db, d, `ev:${id}:r:l13`);
    expect(row(db, id)).toMatchObject({ importance: "中", selected_tag: "課程學習", depth: "長讀" });
  });
  it.each(["分類與重要度", "時長"])("編輯%s遇到 Notion 404 時保留 D1 變更並清掉頁面連結", async (field) => {
    const unavailable = vi.fn(async () => { throw Object.assign(new Error("Page not found"), { status: 404 }); });
    const depthOnly = field === "時長";
    const { db, d } = setup({ setSelects: unavailable, setDepth: unavailable, depthSupported: async () => true });
    const id = add(db, { imp: "低", depth: "短讀", page: "pg-1" });
    db.raw.prepare("UPDATE items SET notion_url=? WHERE id=?").run("https://www.notion.so/pg-1", id);
    await press(db, d, `ev:${id}:r:${depthOnly ? "l20" : "s13"}`);
    expect(unavailable).toHaveBeenCalledTimes(1);
    expect(row(db, id)).toMatchObject({
      importance: depthOnly ? "低" : "中", depth: depthOnly ? "長讀" : "短讀", notion_page_id: null, notion_url: null,
    });
    expect(d.edits.at(-1).kb.inline_keyboard.flat().some((b) => b.text === "在 Notion 開啟")).toBe(false);
  });
  it("全部沒變：提示「沒有變更」、回原卡片、不呼叫 Notion", async () => {
    const setSelects = vi.fn();
    const { db, d } = setup({ setSelects });
    const id = add(db, { imp: "中", depth: "短讀" });
    await press(db, d, `ev:${id}:r:s10`);
    expect(d.answers.at(-1)).toBe("沒有變更"); expect(setSelects).not.toHaveBeenCalled(); expect(events(db, "edited")).toHaveLength(0);
    expect(d.edits.at(-1).kb.inline_keyboard[0].map((b) => b.callback_data)).toEqual([`rd:${id}:r`, `rr:${id}:r`, `sb:中:${id}`]);
  });
  it("沒有 Notion 頁面的項目只改 D1；取消回原卡片不改資料；壞掉的暫存碼忽略", async () => {
    const setSelects = vi.fn();
    const { db, d } = setup({ setSelects });
    const id = add(db, { imp: "中" }); db.raw.prepare("UPDATE items SET notion_page_id=NULL WHERE id=?").run(id);
    await press(db, d, `ev:${id}:r:s20`);
    expect(setSelects).not.toHaveBeenCalled(); expect(row(db, id).importance).toBe("低");
    await press(db, d, `ev:${id}:r:zzz`); await press(db, d, `eu:${id}:r:zzz`);
    expect(row(db, id).importance).toBe("低");
    await press(db, d, `ex:${id}:r`);
    expect(d.edits.at(-1).t).not.toContain("編輯中");
    expect(events(db, "edited")).toHaveLength(1);
  });
  it("每個項目的暫存互相獨立：A 的暫存不會影響 B", async () => {
    const { db, d } = setup({ setSelects: vi.fn(async () => {}) });
    const a = add(db, { imp: "低" }), b = add(db, { imp: "低" });
    await press(db, d, `ed:${a}:r`); await press(db, d, `ed:${b}:r`);
    await press(db, d, `ev:${a}:r:s00`);
    expect(row(db, a).importance).toBe("高"); expect(row(db, b).importance).toBe("低");
  });
  it("每日推播卡按編輯：另送獨立編輯卡（不動推播卡）；儲存後回到獨立卡、記 edited(daily)", async () => {
    const { db, d } = setup({ setSelects: vi.fn(async () => {}) });
    const id = add(db, { imp: "中", depth: "短讀" });
    await press(db, d, `ed:${id}:d`, 800);
    expect(d.sent).toHaveLength(1); expect(d.edits).toHaveLength(0);
    expect(btns(d.sent[0]).some((b) => b.callback_data.startsWith(`ev:${id}:e:`))).toBe(true);
    await press(db, d, `ev:${id}:e:s00`, 801);
    expect(events(db, "edited")[0].source).toBe("daily");
    expect(d.edits.at(-1).kb.inline_keyboard[0].map((b) => b.callback_data)).toEqual([`ed:${id}:e`]);
    expect(d.edits.at(-1).t).toContain("高");
  });
  it("推播卡某則按過按鈕後，該則的編輯鈕一併移除；非已歸檔項目不能編輯", async () => {
    const { db, d } = setup();
    d.marks = []; d.tg.editReplyMarkup = async (c, m, kb) => d.marks.push(kb);
    const a = add(db, { depth: "短讀" }), b = add(db, { depth: "短讀" });
    await runScheduled({ cron: "0 0 * * *" }, ENV(db), d);
    const kb0 = d.sent.at(-1).extra.reply_markup;
    await send(db, d, { callback_query: { id: "c", from: { id: 42 }, data: `sk:${a}`, message: { message_id: 101, chat: { id: 42 }, reply_markup: kb0 } } });
    const after = d.marks.at(-1).inline_keyboard;
    expect(after.flat().some((x) => x.callback_data === `ed:${a}:d`)).toBe(false);
    expect(after.flat().some((x) => x.callback_data === `ed:${b}:d`)).toBe(true);
    const done = add(db, { status: "閱讀完畢" });
    await press(db, d, `ed:${done}:r`);
    expect(d.answers.at(-1)).toContain("讀完");
  });
});

describe("Notion 缺屬性（400）：歸檔仍成功", () => {
  const env = { NOTION_TOKEN: "n", NOTION_DATA_SOURCE_ID: "ds" };
  const item = { title: "T", url: "https://u", one_liner: "S", selected_tag: "其他", importance: "高", depth: "長讀", platform: "IG" };
  const DEPTH_PROP = { 消化方式: { type: "select", select: { options: ["短讀", "中讀", "長讀"].map((name) => ({ name })) } } };
  const stub = (handler) => { const calls = []; vi.stubGlobal("fetch", vi.fn(async (url, init) => { const body = init.body ? JSON.parse(init.body) : null; calls.push({ url, method: init.method, body }); return handler(url, init, body, calls); })); return calls; };
  const ok = (j) => ({ ok: true, status: 200, json: async () => j, text: async () => JSON.stringify(j) });
  const bad = (msg) => ({ ok: false, status: 400, text: async () => msg });
  it("欄位檢查說有、建頁卻 400 點名「消化方式」→ 拿掉該屬性重試一次，其他屬性照常寫入", async () => {
    const calls = stub((url, init, body) => init.method === "GET" ? ok({ properties: DEPTH_PROP }) : body.properties.消化方式 ? bad("消化方式 is not a property that exists.") : ok({ id: "pid", url: "u" }));
    const r = await archiveToNotion(env, item);
    expect(r).toMatchObject({ id: "pid", dropped: ["消化方式"] });
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(2);
    expect(Object.keys(posts[1].body.properties).sort()).toEqual(["平台", "摘要", "日期", "標題", "標籤", "狀態", "連結", "重要度"].sort());
  });
  it("400 訊息沒點名屬性、但有帶消化方式 → 先拿掉消化方式重試", async () => {
    const calls = stub((url, init, body) => init.method === "GET" ? ok({ properties: DEPTH_PROP }) : body.properties.消化方式 ? bad("validation_error") : ok({ id: "p2" }));
    expect((await archiveToNotion(env, item)).dropped).toEqual(["消化方式"]);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });
  it("點名其他選填屬性（例如平台）也一樣拿掉重試；點名「狀態」或重試仍失敗 → 拋錯，帶狀態碼與屬性名（不含 secret）", async () => {
    stub((url, init, body) => init.method === "GET" ? ok({ properties: {} }) : body.properties.平台 ? bad("平台 is expected to be select") : ok({ id: "p3" }));
    expect((await archiveToNotion(env, item)).dropped).toEqual(["平台"]);
    stub((url, init) => init.method === "GET" ? ok({ properties: {} }) : bad("狀態 select option 已歸檔 ntn_SECRET123 not found"));
    const e = await archiveToNotion({ ...env, NOTION_TOKEN: "ntn_SECRET123" }, item).catch((x) => x);
    expect(e.status).toBe(400); expect(e.props).toEqual(["狀態"]); expect(e.message).not.toContain("SECRET123");
    stub((url, init, body) => init.method === "GET" ? ok({ properties: {} }) : bad("日期 is not a property that exists"));
    const e2 = await archiveToNotion(env, item).catch((x) => x);
    expect(e2.status).toBe(400); expect(e2.props).toEqual(["日期"]);
  });
  it("Bot 端：缺屬性仍歸檔成功並附說明；真的失敗時回覆狀態碼與屬性名，狀態維持待確認可重按", async () => {
    const { db, d } = setup({ summarize: async () => R({ depth: "長讀" }), archive: async () => ({ id: "11111111-2222", url: "https://www.notion.so/x", dropped: ["消化方式"] }) });
    await send(db, d, msg("看這個 https://example.com/q"));
    const id = db.raw.prepare("SELECT id FROM items").get().id;
    await send(db, d, cb(`ok:${id}`, 101));
    expect(row(db, id).status).toBe("已歸檔");
    expect(d.sent.at(-1).text).toContain("沒有「消化方式」欄位");
    // 失敗路徑
    const f = setup({ summarize: async () => R(), archive: async () => { throw Object.assign(new Error("x"), { status: 400, props: ["標籤"] }); } });
    await send(f.db, f.d, msg("看這個 https://example.com/r"));
    const id2 = f.db.raw.prepare("SELECT id FROM items").get().id;
    await send(f.db, f.d, cb(`ok:${id2}`, 101));
    expect(row(f.db, id2).status).toBe("待確認");
    expect(f.d.sent.at(-1).text).toContain("Notion 回應 400"); expect(f.d.sent.at(-1).text).toContain("標籤");
    f.d.archive = async () => ({ id: "p9", url: "u", dropped: [] });
    await send(f.db, f.d, cb(`ok:${id2}`, 101)); // 再按一次：重試成功
    expect(row(f.db, id2).status).toBe("已歸檔");
  });
});

describe("/read 分頁", () => {
  const press = (db, d, data, mid = 900) => send(db, d, cb(data, mid));
  const titles = (db, n, o = {}) => { const ids = []; for (let i = 1; i <= n; i++) ids.push(add(db, { imp: "高", title: `T${String(i).padStart(2, "0")}`, at: `2026-01-${String(i).padStart(2, "0")}T00:00:00Z`, ...o })); return ids; };
  it("12 則：每頁 5 筆、第 1／3 頁只有下一頁；翻頁原地更新（editText，不另送訊息）", async () => {
    const { db, d } = setup();
    titles(db, 12, { depth: "短讀" });
    await send(db, d, msg("/read"));
    const m = d.sent[0];
    await press(db, d, "rl:q:高", m.message_id);
    expect(m.text).toContain("第 1／3 頁，共 12 則"); expect(m.text).toContain("T01"); expect(m.text).not.toContain("T06");
    const kb = m.extra.reply_markup.inline_keyboard;
    expect(kb).toHaveLength(7); expect(kb.at(-2).map((b) => b.text)).toEqual(["➡️ 下一頁"]);
    await press(db, d, kb.at(-2)[0].callback_data, m.message_id);
    expect(d.sent).toHaveLength(1);
    const e = d.edits.at(-1);
    expect(e.m).toBe(m.message_id); expect(e.t).toContain("第 2／3 頁，共 12 則"); expect(e.t).toContain("6. T06"); expect(e.t).not.toContain("T01");
    expect(e.kb.inline_keyboard.at(-2).map((b) => b.text)).toEqual(["⬅️ 上一頁", "➡️ 下一頁"]);
    await press(db, d, e.kb.inline_keyboard.at(-2)[1].callback_data, m.message_id);
    const last = d.edits.at(-1);
    expect(last.t).toContain("第 3／3 頁，共 12 則"); expect(last.t).toContain("T12"); expect(last.t).not.toContain("T10");
    expect(last.kb.inline_keyboard).toHaveLength(4); // 2 則＋導覽列＋返回
    expect(last.kb.inline_keyboard.at(-2).map((b) => b.text)).toEqual(["⬅️ 上一頁"]);
  });
  it("只有一頁：沒有導覽鈕；頁碼超出範圍會夾回最後一頁", async () => {
    const { db, d } = setup();
    titles(db, 3, { depth: "短讀" });
    await press(db, d, "rl:q:高");
    expect(d.edits.at(-1).t).toContain("第 1／1 頁，共 3 則");
    expect(d.edits.at(-1).kb.inline_keyboard).toHaveLength(4);
    await press(db, d, "rp:q:高:9");
    expect(d.edits.at(-1).t).toContain("第 1／1 頁");
  });
  it("深讀清單與已放生清單也分頁；點標題仍開導讀卡；進行中標 🚧", async () => {
    const { db, d } = setup();
    const ids = titles(db, 7, { depth: "長讀" });
    db.raw.prepare("UPDATE items SET in_progress_at='2026-02-01T00:00:00Z' WHERE id=?").run(ids[0]);
    await press(db, d, "rl:d:高");
    expect(d.edits.at(-1).t).toContain("🚧 T01"); expect(d.edits.at(-1).t).toContain("第 1／2 頁，共 7 則");
    await press(db, d, "rp:d:高:1");
    expect(d.edits.at(-1).kb.inline_keyboard[0][0].callback_data).toMatch(new RegExp(`^rv:${ids[5]}:`));
    for (let i = 0; i < 6; i++) add(db, { status: "已放生", title: `R${i}` });
    await press(db, d, "rx");
    expect(d.edits.at(-1).t).toContain("第 1／2 頁，共 6 則");
    await press(db, d, d.edits.at(-1).kb.inline_keyboard.at(-2)[0].callback_data);
    expect(d.edits.at(-1).t).toContain("第 2／2 頁");
    expect(d.edits.at(-1).kb.inline_keyboard[0][0].callback_data).toMatch(/^rb:/);
  });
  it("第 3 頁開卡後返回原頁；剩餘頁數變少時夾回最後一頁", async () => {
    const { db, d } = setup();
    const ids = titles(db, 12, { depth: "長讀" });
    await send(db, d, msg("/read"));
    const m = d.sent[0];
    const click = (text) => press(db, d, btns(m).find((b) => b.text === text).callback_data, m.message_id);
    await click("📖 長讀 (12)");
    await click("高 (12)");
    await click("➡️ 下一頁");
    await click("➡️ 下一頁");
    await click("T11");
    expect(m.text).toContain("📖 T11");
    await click("📌 設為進行中");
    await click("⏭ 下次再說");
    expect(m.text).toContain("第 3／3 頁，共 12 則");
    expect(m.text).toContain("T12");
    await click("T12");
    db.raw.prepare("UPDATE items SET status='閱讀完畢' WHERE id IN (?, ?)").run(ids[0], ids[1]);
    await click("⏭ 下次再說");
    expect(m.text).toContain("第 2／2 頁，共 10 則");
    expect(d.sent).toHaveLength(1);
  });
  it("深讀時段候選仍固定 5 則、不分頁", async () => {
    const { db, d } = setup();
    titles(db, 9, { depth: "長讀" });
    await runScheduled({ cron: "30 12 * * TUE,THU" }, ENV(db), d);
    expect(btns(d.sent[0]).filter((b) => b.callback_data.startsWith("dv:"))).toHaveLength(5);
    expect(btns(d.sent[0]).some((b) => b.callback_data.startsWith("rp:"))).toBe(false);
  });
});

describe("預設依賴（正式環境走的組合）", () => {
  it("不帶 deps 也能組出所有依賴（缺 import 會在這裡爆）並正常回覆", async () => {
    const calls = [];
    vi.stubGlobal("fetch", vi.fn(async (url, init) => { calls.push(String(url)); return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }), text: async () => "" }; }));
    const db = makeDb();
    const id = add(db, { imp: "低", page: "pg-9" });
    const env = { ...ENV(db), NOTION_TOKEN: "n", NOTION_DATA_SOURCE_ID: "ds" };
    await handleUpdate(cb(`ev:${id}:r:l00`), env);
    expect(row(db, id)).toMatchObject({ importance: "高", depth: "長讀" });
    expect(calls.some((u) => u.includes("api.notion.com/v1/pages/pg-9"))).toBe(true);
  });
});

describe("/notioncheck 與 Notion 錯誤說明", () => {
  const SECRET = "ntn_TOPSECRET999";
  const env = (db, extra = {}) => ({ ...ENV(db), NOTION_TOKEN: SECRET, NOTION_DATA_SOURCE_ID: "42946025-8e55-81ec-a055-000b44e31aa4", ...extra });
  const res = (status, j) => ({ ok: status < 400, status, text: async () => JSON.stringify(j), json: async () => j });
  const routes = (map) => vi.stubGlobal("fetch", vi.fn(async (url) => { const u = String(url); for (const [k, v] of Object.entries(map)) if (u.endsWith(k)) return v; throw new Error("unexpected " + u); }));
  it("不在指令選單；非 owner 無效", async () => {
    expect(MENU_COMMANDS.some((c) => c.command === "notioncheck")).toBe(false);
    const db = makeDb(), d = makeDeps({ notionCheck: vi.fn(async () => "x") });
    await handleUpdate({ message: { message_id: 1, from: { id: 7 }, chat: { id: 7 }, text: "/notioncheck" } }, env(db), d);
    expect(d.sent).toHaveLength(0); expect(d.notionCheck).not.toHaveBeenCalled();
  });
  it("三項都正常：token 有效含 integration 名稱、欄位清單與「消化方式」有無、ID 前 8 後 4 且相符；不輸出 token 或完整 ID", async () => {
    routes({ "/v1/users/me": res(200, { name: "囤囤鼠", object: "user" }), "/v1/data_sources/42946025-8e55-81ec-a055-000b44e31aa4": res(200, { properties: { 標題: { type: "title" }, 狀態: { type: "select" } } }) });
    const db = makeDb(), d = makeDeps();
    await handleUpdate(msg("/notioncheck"), env(db), d);
    const t = d.sent[0].text;
    expect(t).toContain("a) token：有效"); expect(t).toContain("囤囤鼠");
    expect(t).toContain("標題（title）"); expect(t).toContain("狀態（select）"); expect(t).toContain("「消化方式」select 欄位：沒有");
    expect(t).toContain("42946025…31aa4".replace("…31aa4", "…1aa4")); expect(t).toContain("相符"); expect(t).not.toContain("不相符");
    expect(t).not.toContain(SECRET); expect(t).not.toContain("42946025-8e55");
  });
  it("有「消化方式」select 欄位 → 顯示有；選項還是舊的就提示缺哪些、要在 Notion 改成 短讀／中讀／長讀；齊全則顯示齊全", async () => {
    const ds = (options) => routes({ "/v1/users/me": res(200, { name: "x" }), "/v1/data_sources/42946025-8e55-81ec-a055-000b44e31aa4": res(200, { properties: { 消化方式: { type: "select", select: { options: options.map((name) => ({ name })) } } } }) });
    ds(["快讀", "深讀"]);
    let t = await notionCheck(env(makeDb()));
    expect(t).toContain("「消化方式」select 欄位：有"); expect(t).toContain("缺 短讀、中讀、長讀"); expect(t).toContain("Bot 才會同步");
    ds(["短讀", "中讀", "長讀"]);
    t = await notionCheck(env(makeDb()));
    expect(t).toContain("短讀／中讀／長讀齊全");
  });
  it("token 無效（401）與 data source 找不到（404）：各一行含 HTTP 狀態、code、message 前 150 字，secret 已遮蔽；ID 不相符", async () => {
    const long = "Could not find data source with ID. " + "x".repeat(300) + ` ${SECRET}`;
    routes({ "/v1/users/me": res(401, { code: "unauthorized", message: `API token is invalid. ${SECRET}` }), "/v1/data_sources/aaaaaaaa-0000-0000-0000-00000000bbbb": res(404, { code: "object_not_found", message: long }) });
    const t = await notionCheck(env(makeDb(), { NOTION_DATA_SOURCE_ID: "aaaaaaaa-0000-0000-0000-00000000bbbb" }));
    const [a, b, c] = t.split("\n").slice(1).filter((l) => !l.startsWith("   "));
    expect(a).toContain("HTTP 401"); expect(a).toContain("code：unauthorized"); expect(a).toContain("[redacted]");
    expect(b).toContain("HTTP 404"); expect(b).toContain("code：object_not_found");
    expect(b.split("message：")[1].length).toBeLessThanOrEqual(150);
    expect(c).toContain("aaaaaaaa…bbbb"); expect(c).toContain("不相符");
    expect(t).not.toContain(SECRET);
  });
  it("網路錯誤／逾時也各自一行；沒設定 token 或 ID 會直接說明", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); }));
    const t = await notionCheck(env(makeDb()));
    expect(t).toContain("code：timeout");
    const t2 = await notionCheck({});
    expect(t2).toContain("未設定 NOTION_TOKEN"); expect(t2).toContain("未設定 NOTION_DATA_SOURCE_ID");
  });
  it("歸檔失敗訊息帶 Notion 狀態碼、code、message 前 100 字（secret 已遮蔽），狀態維持待確認", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => res(404, { code: "object_not_found", message: `Could not find database. ${"y".repeat(300)} ${SECRET}` })));
    const out = await archiveToNotion({ NOTION_TOKEN: SECRET, NOTION_DATA_SOURCE_ID: "ds" }, { title: "T", selected_tag: "其他", importance: "高", url: "u" }).catch((e) => e);
    expect(out.status).toBe(404); expect(out.code).toBe("object_not_found"); expect(out.apiMessage).not.toContain(SECRET);
    const { db, d } = setup({ summarize: async () => R(), archive: async () => { throw out; } });
    await send(db, d, msg("看這個 https://example.com/z"));
    const id = db.raw.prepare("SELECT id FROM items").get().id;
    await send(db, d, cb(`ok:${id}`, 101));
    const t = d.sent.at(-1).text;
    expect(t).toContain("Notion 回應 404"); expect(t).toContain("code：object_not_found"); expect(t).toContain("message：Could not find database.");
    expect(t.split("message：")[1].split("（資料")[0].length).toBeLessThanOrEqual(100 + 4);
    expect(t).not.toContain(SECRET);
    expect(row(db, id).status).toBe("待確認");
  });
});
