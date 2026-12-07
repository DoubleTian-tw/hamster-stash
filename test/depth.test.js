import { describe, it, expect, vi, afterEach } from "vitest";
import { handleUpdate } from "../src/handler.js";
import { runScheduled } from "../src/scheduled.js";
import { buildDigest } from "../src/digest.js";
import { normalize, classifyDepth, composeDepthInput, GeminiError, SCHEMA } from "../src/gemini.js";
import { archiveToNotion, notionDepthSupported } from "../src/notion.js";
import { keyboard, formatReading } from "../src/telegram.js";
import { MENU_COMMANDS } from "../src/commands.js";
import * as dbm from "../src/db.js";
import { makeDb, makeDeps, ENV, msg, R } from "./helpers.js";
import wrangler from "../wrangler.jsonc?raw";

afterEach(() => vi.unstubAllGlobals());

let n = 0;
function add(db, o = {}) {
  n++;
  db.raw.prepare("INSERT INTO items (chat_id,message_id,src_key,url,original_url,title,one_liner,key_points,list_items,cautions,selected_tag,importance,platform,status,notion_page_id,created_at,depth,in_progress_at,raw_text) VALUES (42,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(n, "d" + n, `https://x.y/${n}`, `https://x.y/${n}`, o.title ?? `標題${n}`, "一句話", JSON.stringify(["p1", "p2"]), JSON.stringify(o.li ?? []), "[]", "AI 新聞", o.imp ?? "中", "IG", o.status ?? "已歸檔", o.page ?? `pg${n}-x`, o.at ?? `2026-01-0${(n % 9) + 1}T00:00:00Z`, o.depth ?? null, o.prog ?? null, o.raw ?? "原文");
  return db.raw.prepare("SELECT id FROM items WHERE src_key=?").get("d" + n).id;
}
const row = (db, id) => db.raw.prepare("SELECT * FROM items WHERE id=?").get(id);
const events = (db, type) => db.raw.prepare("SELECT * FROM events WHERE type=? ORDER BY id").all(type);
const cb = (data, mid = 500) => ({ callback_query: { id: "c1", from: { id: 42 }, data, message: { message_id: mid, chat: { id: 42 } } } });
const setup = (over) => {
  const db = makeDb(), d = makeDeps(over);
  d.answers = []; d.tg.answerCallback = async (_i, t) => d.answers.push(t);
  d.edits = []; d.tg.editText = async (c, m, t, kb) => d.edits.push({ m, t, kb });
  d.marks = []; d.tg.editReplyMarkup = async (c, m, kb) => d.marks.push({ m, kb });
  return { db, d };
};
const send = (db, d, u) => handleUpdate(u, ENV(db), d);
const btns = (m) => m.extra.reply_markup.inline_keyboard.flat();
const DEEP_CRON = "30 12 * * TUE,THU";

describe("Gemini 判斷消化方式", () => {
  it("摘要 schema 含 depth 且必填；normalize 只接受快讀／深讀，其餘退回快讀", () => {
    expect(SCHEMA.required).toContain("depth");
    const base = { title: "t", one_liner: "o", tags: ["其他", "AI 新聞"] };
    expect(normalize({ ...base, depth: "深讀" }).depth).toBe("深讀");
    expect(normalize({ ...base, depth: "快讀" }).depth).toBe("快讀");
    expect(normalize({ ...base, depth: "亂寫" }).depth).toBe("快讀");
    expect(normalize(base).depth).toBe("快讀");
  });
  const geminiRes = (depth) => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(depth ? { depth } : { nope: 1 }) }] } }] }) });
  it("classifyDepth：單次精簡呼叫（不帶原文以外的圖片），回傳 depth", async () => {
    const f = vi.fn(async () => geminiRes("深讀")); vi.stubGlobal("fetch", f);
    const r = await classifyDepth({ GEMINI_API_KEY: "k" }, { title: "T", one_liner: "O", list_items: JSON.stringify(["a", "b"]), raw_text: "x".repeat(5000) }, { sleep: async () => {} });
    expect(r).toEqual({ depth: "深讀" });
    expect(f).toHaveBeenCalledTimes(1);
    const body = JSON.parse(f.mock.calls[0][1].body);
    expect(body.generationConfig.responseJsonSchema.required).toEqual(["depth"]);
    expect(body.contents[0].parts[0].text.length).toBeLessThan(2500); // 原文只節錄
  });
  it("classifyDepth：503 與 429 各重試 1 次；解析失敗與 402 不重試", async () => {
    const seq = (...rs) => { const q = [...rs]; return vi.fn(async () => q.shift()); };
    let f = seq({ ok: false, status: 503 }, geminiRes("快讀")); vi.stubGlobal("fetch", f);
    const sleep = vi.fn(async () => {});
    expect((await classifyDepth({}, {}, { sleep })).depth).toBe("快讀");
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

describe("確認卡：預選消化方式與切換", () => {
  it("Gemini 判深讀 → 卡片預選深讀；不增加必按步驟：標籤＋重要度選完就歸檔並帶 depth", async () => {
    const { db, d } = setup({ summarize: async () => R({ depth: "深讀" }) });
    await send(db, d, msg("看這個 https://example.com/course"));
    const it = db.raw.prepare("SELECT * FROM items").get();
    expect(it.depth).toBe("深讀");
    const toggle = btns(d.sent[0]).find((b) => b.callback_data === `dp:${it.id}`);
    expect(toggle.text).toContain("📖深讀");
    await send(db, d, cb(`t:${it.id}:0`, 101));
    await send(db, d, cb(`p:${it.id}:高`, 101));
    expect(row(db, it.id).status).toBe("已歸檔");
    expect(row(db, it.id).depth).toBe("深讀");
    expect(d.sent.at(-1).text).toContain("消化方式：📖深讀");
  });
  it("按切換：深讀↔快讀，更新 D1、重畫按鈕、記 depth_changed(manual)；已選標籤保留；不歸檔", async () => {
    const { db, d } = setup({ summarize: async () => R({ depth: "深讀" }) });
    await send(db, d, msg("看這個 https://example.com/a"));
    const id = db.raw.prepare("SELECT id FROM items").get().id;
    await send(db, d, cb(`t:${id}:0`, 101));
    d.marks.length = 0;
    await send(db, d, cb(`dp:${id}`, 101));
    expect(row(db, id).depth).toBe("快讀");
    expect(row(db, id).selected_tag).toBe("AI 新聞");
    expect(row(db, id).status).toBe("待確認");
    expect(d.marks.at(-1).kb.inline_keyboard.flat().find((b) => b.callback_data === `dp:${id}`).text).toContain("⚡快讀");
    await send(db, d, cb(`dp:${id}`, 101));
    expect(row(db, id).depth).toBe("深讀");
    expect(events(db, "depth_changed").map((e) => e.source)).toEqual(["manual", "manual"]);
  });
  it("舊卡（bot_message_id 不符）的切換按鈕失效", async () => {
    const { db, d } = setup({ summarize: async () => R({ depth: "深讀" }) });
    await send(db, d, msg("看這個 https://example.com/a"));
    const id = db.raw.prepare("SELECT id FROM items").get().id;
    await send(db, d, cb(`dp:${id}`, 999));
    expect(row(db, id).depth).toBe("深讀");
    expect(d.answers.at(-1)).toContain("已更新");
  });
  it("上線前的待確認項目（depth 為空）：卡片顯示快讀，歸檔時補成快讀", () => {
    const kb = keyboard({ id: 1, candidate_tags: "[]", depth: null }, ["A"]);
    expect(kb.inline_keyboard.flat().find((b) => b.callback_data === "dp:1").text).toContain("⚡快讀");
  });
});

describe("Notion「消化方式」欄位：有才寫、沒有就略過", () => {
  const env = { NOTION_TOKEN: "n", NOTION_DATA_SOURCE_ID: "ds" };
  const item = { title: "T", url: "https://u", one_liner: "S", selected_tag: "其他", importance: "高", depth: "深讀" };
  const stub = (props) => {
    const calls = [];
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      calls.push({ url, method: init.method, body: init.body && JSON.parse(init.body) });
      if (init.method === "GET") return { ok: true, status: 200, json: async () => ({ properties: props }) };
      return { ok: true, status: 200, json: async () => ({ id: "pid", url: "u" }) };
    }));
    return calls;
  };
  it("資料庫有 select 欄位 → 寫入；沒有 → 不帶該屬性（不改資料庫結構、不 PATCH schema）", async () => {
    let calls = stub({ 消化方式: { type: "select" } });
    await archiveToNotion(env, item);
    expect(calls.find((c) => c.method === "POST").body.properties.消化方式).toEqual({ select: { name: "深讀" } });
    calls = stub({ 標題: { type: "title" } });
    await archiveToNotion(env, item);
    expect(calls.find((c) => c.method === "POST").body.properties.消化方式).toBeUndefined();
    expect(calls.every((c) => c.method === "GET" || c.url.endsWith("/pages"))).toBe(true);
  });
  it("欄位型別不是 select、或查 schema 失敗 → 視為沒有", async () => {
    stub({ 消化方式: { type: "rich_text" } });
    expect(await notionDepthSupported(env)).toBe(false);
    vi.stubGlobal("fetch", async () => { throw new Error("net"); });
    expect(await notionDepthSupported(env)).toBe(false);
  });
});

describe("每日推播：只推快讀", () => {
  it("深讀不進每日 3 則；depth 為空視同快讀；進行中的深讀也不推", async () => {
    const { db, d } = setup();
    const q1 = add(db, { imp: "低", depth: "快讀" }), nul = add(db, { imp: "中" });
    const deepHi = add(db, { imp: "高", depth: "深讀" }), prog = add(db, { imp: "高", depth: "深讀", prog: "2026-02-01T00:00:00Z" });
    await runScheduled({ cron: "0 0 * * *" }, ENV(db), d);
    expect(d.sent).toHaveLength(1);
    const ids = btns(d.sent[0]).map((b) => b.callback_data).filter((c) => c.startsWith("sk:")).map((c) => Number(c.slice(3)));
    expect(ids).toEqual([nul, q1]);
    expect(ids).not.toContain(deepHi); expect(ids).not.toContain(prog);
  });
  it("只有深讀：每日不發訊息", async () => {
    const { db, d } = setup();
    add(db, { depth: "深讀" });
    await runScheduled({ cron: "0 0 * * *" }, ENV(db), d);
    expect(d.sent).toHaveLength(0);
  });
});

describe("深讀時段", () => {
  it("cron 設定：免費方案 5 個上限內共 4 個，含深讀兩組", () => {
    for (const c of ["0 0 * * *", "0 1 * * SUN", DEEP_CRON, "0 2 * * SAT"]) expect(wrangler).toContain(`"${c}"`);
    expect((wrangler.match(/"[0-9*/, ]+ [^"]+"/g) || []).length).toBe(4);
  });
  it("一則訊息：上次挑的在最上面（最多 2 則），下面最多 5 則候選（重要度高→收藏最早），每則一顆標題按鈕", async () => {
    const { db, d } = setup();
    const p1 = add(db, { depth: "深讀", imp: "低", prog: "2026-02-01T00:00:00Z", title: "進行甲" });
    const lowOld = add(db, { depth: "深讀", imp: "低", at: "2025-01-01T00:00:00Z", title: "低舊" });
    const midOld = add(db, { depth: "深讀", imp: "中", at: "2025-02-01T00:00:00Z", title: "中舊" });
    const hi2 = add(db, { depth: "深讀", imp: "高", at: "2025-03-01T00:00:00Z", title: "高二" });
    const hi1 = add(db, { depth: "深讀", imp: "高", at: "2025-01-01T00:00:00Z", title: "高一" });
    const midNew = add(db, { depth: "深讀", imp: "中", at: "2026-01-01T00:00:00Z", title: "中新" });
    const extra = add(db, { depth: "深讀", imp: "低", at: "2026-06-01T00:00:00Z", title: "第七則" });
    add(db, { depth: "快讀", title: "快讀不列" });
    await runScheduled({ cron: DEEP_CRON }, ENV(db), d);
    expect(d.sent).toHaveLength(1);
    const t = d.sent[0].text;
    expect(t.indexOf("上次挑的")).toBeLessThan(t.indexOf("進行甲"));
    expect(t.indexOf("進行甲")).toBeLessThan(t.indexOf("高一"));
    expect(btns(d.sent[0]).map((b) => b.callback_data)).toEqual([p1, hi1, hi2, midOld, midNew, lowOld].map((id) => `dv:${id}`));
    expect(t).not.toContain("第七則"); expect(t).not.toContain("快讀不列");
    expect(extra).toBeGreaterThan(0);
    expect(d.sent[0].extra.reply_markup.inline_keyboard.every((r) => r.length === 1)).toBe(true);
  });
  it("週六 cron 同樣觸發；沒有候選也沒有進行中 → 不發訊息", async () => {
    const { db, d } = setup();
    add(db, { depth: "快讀" });
    await runScheduled({ cron: "30 12 * * TUE,THU" }, ENV(db), d);
    await runScheduled({ cron: "0 2 * * SAT" }, ENV(db), d);
    expect(d.sent).toHaveLength(0);
    add(db, { depth: "深讀" });
    await runScheduled({ cron: "0 2 * * SAT" }, ENV(db), d);
    expect(d.sent).toHaveLength(1);
  });
  it("只有進行中沒有候選：仍發訊息", async () => {
    const { db, d } = setup();
    add(db, { depth: "深讀", prog: "2026-02-01T00:00:00Z" });
    await runScheduled({ cron: DEEP_CRON }, ENV(db), d);
    expect(d.sent).toHaveLength(1);
  });
  it("點標題：設 in_progress_at、記 picked(deep)、展開完整導讀卡（三顆按鈕＋原文連結）", async () => {
    const { db, d } = setup();
    const id = add(db, { depth: "深讀", li: ["步驟一", "步驟二"] });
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
    const id = add(db, { depth: "深讀", prog: "2026-02-01T00:00:00Z" });
    await send(db, d, cb(`dv:${id}`));
    expect(d.sent).toHaveLength(1);
    expect(row(db, id).in_progress_at).toBe("2026-02-01T00:00:00Z");
    expect(events(db, "picked")).toHaveLength(0);
  });
  it("進行中已有 2 則：不能再挑新的，提示先替舊的決定去向；舊的標題按鈕仍可打開", async () => {
    const { db, d } = setup();
    const a = add(db, { depth: "深讀", prog: "2026-02-01T00:00:00Z", title: "舊甲" }), b = add(db, { depth: "深讀", prog: "2026-02-02T00:00:00Z", title: "舊乙" });
    const fresh = add(db, { depth: "深讀" });
    await send(db, d, cb(`dv:${fresh}`));
    expect(row(db, fresh).in_progress_at).toBeNull();
    expect(events(db, "picked")).toHaveLength(0);
    expect(d.answers.at(-1)).toContain("先替舊的決定去向");
    expect(d.sent[0].text).toContain("舊甲");
    expect(btns(d.sent[0]).map((x) => x.callback_data)).toEqual([`dv:${a}`, `dv:${b}`]);
  });
  it("看完了／放生清掉進行中、記事件 source=deep；下次再說保留進行中並記 snoozed(deep)", async () => {
    const { db, d } = setup();
    const a = add(db, { depth: "深讀", prog: "2026-02-01T00:00:00Z" }), b = add(db, { depth: "深讀", prog: "2026-02-02T00:00:00Z" }), c = add(db, { depth: "深讀", prog: "2026-02-03T00:00:00Z" });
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
    const fresh = add(db, { depth: "深讀" });
    await send(db, d, cb(`dv:${fresh}`));
    expect(row(db, fresh).in_progress_at).toBeTruthy();
  });
  it("深讀項目被 Notion 同步改為閱讀完畢／放生時，一併清掉進行中", async () => {
    const db = makeDb();
    const a = add(db, { depth: "深讀", prog: "2026-02-01T00:00:00Z", page: "aaaa" }), keep = add(db, { page: "bbbb" });
    await dbm.applyNotionStates(db, new Map([["aaaa", "閱讀完畢"], ["bbbb", "已歸檔"]]));
    expect(row(db, a).in_progress_at).toBeNull();
    expect(row(db, keep).status).toBe("已歸檔");
  });
});

describe("/read：快讀／深讀／已放生 三種入口", () => {
  it("第一層三個入口帶數量；快讀含 depth 為空者", async () => {
    const { db, d } = setup();
    add(db, { depth: "快讀" }); add(db, {}); add(db, { depth: "深讀" }); add(db, { status: "已放生" });
    await send(db, d, msg("/read"));
    expect(btns(d.sent[0]).map((b) => [b.text, b.callback_data])).toEqual([["⚡ 快讀 (2)", "rt:q"], ["📖 深讀 (1)", "rt:d"], ["🫳 已放生 (1)", "rx"]]);
  });
  it("深讀 → 重要度 → 清單只列深讀（進行中標 🚧）→ 點標題的導讀卡有「設為進行中」與切換按鈕", async () => {
    const { db, d } = setup();
    const dp = add(db, { depth: "深讀", imp: "高", title: "深讀高", prog: "2026-02-01T00:00:00Z" }), dq = add(db, { depth: "深讀", imp: "高", title: "深讀高二" });
    add(db, { depth: "快讀", imp: "高", title: "快讀高" });
    await send(db, d, cb("rt:d"));
    expect(btns(d.sent[0]).map((b) => b.text)).toEqual(["高 (2)", "中 (0)", "低 (0)"]);
    await send(db, d, cb("rl:d:高"));
    expect(d.sent[1].text).toContain("🚧 深讀高"); expect(d.sent[1].text).not.toContain("快讀高");
    await send(db, d, cb(`rv:${dq}`));
    const kb = d.sent[2].extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    expect(kb).toEqual(expect.arrayContaining([`rd:${dq}:r`, `ip:${dq}`, `dt:${dq}:r`, `sb:高:${dq}`]));
    expect(dp).toBeGreaterThan(0);
  });
  it("快讀入口行為同現行；舊版 rl:高 callback 仍可用（當作快讀）", async () => {
    const { db, d } = setup();
    add(db, { depth: "快讀", imp: "高", title: "快讀高" }); add(db, { depth: "深讀", imp: "高", title: "深讀高" });
    await send(db, d, cb("rl:高"));
    expect(d.sent[0].text).toContain("快讀高"); expect(d.sent[0].text).not.toContain("深讀高");
  });
  it("從 /read 把深讀挑成進行中：記 picked(read)；第三則被擋；重按不重複記", async () => {
    const { db, d } = setup();
    const [a, b, c] = [add(db, { depth: "深讀" }), add(db, { depth: "深讀" }), add(db, { depth: "深讀" })];
    await send(db, d, cb(`ip:${a}`)); await send(db, d, cb(`ip:${a}`)); await send(db, d, cb(`ip:${b}`));
    expect(events(db, "picked").map((e) => [e.item_id, e.source])).toEqual([[a, "read"], [b, "read"]]);
    await send(db, d, cb(`ip:${c}`));
    expect(row(db, c).in_progress_at).toBeNull();
    expect(d.answers.at(-1)).toContain("先替舊的決定去向");
  });
  it("快讀項目不能設為進行中", async () => {
    const { db, d } = setup();
    const id = add(db, { depth: "快讀" });
    await send(db, d, cb(`ip:${id}`));
    expect(row(db, id).in_progress_at).toBeNull();
  });
  it("導讀卡切換深度：更新 D1、記 depth_changed(read)、重畫卡片；切成快讀清掉進行中；Notion 有欄位才同步", async () => {
    const setDepth = vi.fn(async () => {});
    const { db, d } = setup({ depthSupported: async () => true, setDepth });
    const id = add(db, { depth: "深讀", prog: "2026-02-01T00:00:00Z", page: "pg-x" });
    await send(db, d, cb(`dt:${id}:r`, 700));
    expect(row(db, id)).toMatchObject({ depth: "快讀", in_progress_at: null });
    expect(d.edits.at(-1).t).toContain("⚡快讀");
    expect(d.edits.at(-1).kb.inline_keyboard.flat().find((b) => b.callback_data === `dt:${id}:r`).text).toContain("改成深讀");
    expect(setDepth).toHaveBeenCalledWith(expect.anything(), "pg-x", "快讀");
    expect(events(db, "depth_changed").map((e) => e.source)).toEqual(["read"]);
  });
  it("Notion 沒有「消化方式」欄位：切換只改 D1，不呼叫 Notion 寫入", async () => {
    const setDepth = vi.fn(async () => {});
    const { db, d } = setup({ depthSupported: async () => false, setDepth });
    const id = add(db, { depth: "快讀" });
    await send(db, d, cb(`dt:${id}:r`));
    expect(row(db, id).depth).toBe("深讀");
    expect(setDepth).not.toHaveBeenCalled();
  });
  it("Notion 寫入失敗不影響 D1 切換", async () => {
    const { db, d } = setup({ depthSupported: async () => true, setDepth: async () => { throw Object.assign(new Error("x"), { status: 500 }); } });
    const id = add(db, { depth: "快讀" });
    await send(db, d, cb(`dt:${id}:r`));
    expect(row(db, id).depth).toBe("深讀");
  });
  it("formatReading 顯示消化方式", () => {
    expect(formatReading({ title: "T", depth: "深讀" })).toContain("📖深讀");
    expect(formatReading({ title: "T" })).toContain("⚡快讀");
  });
});

describe("/backfill_depth", () => {
  it("不在指令選單／說明；非 owner 無效", async () => {
    expect(MENU_COMMANDS.some((c) => c.command === "backfill_depth")).toBe(false);
    const { db, d } = setup({ classifyDepth: vi.fn(async () => ({ depth: "深讀" })) });
    add(db, {});
    await handleUpdate({ message: { message_id: 1, from: { id: 7 }, chat: { id: 7 }, text: "/backfill_depth" } }, ENV(db), d);
    expect(d.sent).toHaveLength(0); expect(d.classifyDepth).not.toHaveBeenCalled();
  });
  it("只處理 depth 為空的已歸檔項目、逐則呼叫；回報快讀／深讀各幾則與標題；寫 D1 與 summarize_call", async () => {
    const classifyDepth = vi.fn(async (_e, it) => ({ depth: it.title.startsWith("課") ? "深讀" : "快讀" }));
    const { db, d } = setup({ classifyDepth });
    const c1 = add(db, { title: "課程一" }), q1 = add(db, { title: "新聞一" }), q2 = add(db, { title: "新聞二" });
    const has = add(db, { title: "已標", depth: "快讀" }), read = add(db, { title: "已讀", status: "閱讀完畢" });
    await send(db, d, msg("/backfill_depth"));
    expect(classifyDepth).toHaveBeenCalledTimes(3);
    expect([c1, q1, q2].map((id) => row(db, id).depth)).toEqual(["深讀", "快讀", "快讀"]);
    expect(row(db, read).depth).toBeNull(); expect(row(db, has).depth).toBe("快讀");
    expect(events(db, "summarize_call")).toHaveLength(3);
    const t = d.sent.at(-1).text;
    expect(t).toContain("⚡ 快讀 2 則、📖 深讀 1 則"); expect(t).toContain("課程一"); expect(t).toContain("新聞二");
    expect(t).toContain("改成快讀／改成深讀");
    expect(t).not.toContain("還有");
  });
  it("失敗的保留為空、可重跑；429 就停手不再打", async () => {
    let calls = 0;
    const classifyDepth = vi.fn(async () => { calls++; if (calls === 2) throw new GeminiError("parse"); return { depth: "快讀" }; });
    const { db, d } = setup({ classifyDepth });
    const ids = [add(db, {}), add(db, {}), add(db, {})];
    await send(db, d, msg("/backfill_depth"));
    expect(ids.map((id) => row(db, id).depth)).toEqual(["快讀", null, "快讀"]);
    expect(d.sent.at(-1).text).toContain("判斷失敗 1 則");
    d.classifyDepth.mockImplementation(async () => ({ depth: "深讀" }));
    await send(db, d, msg("/backfill_depth"));
    expect(row(db, ids[1]).depth).toBe("深讀"); expect(d.classifyDepth).toHaveBeenCalledTimes(4);
    // 429
    const lim = vi.fn(async () => { throw Object.assign(new GeminiError("http", 429)); });
    const s2 = setup({ classifyDepth: lim });
    add(s2.db, {}); add(s2.db, {});
    await send(s2.db, s2.d, msg("/backfill_depth"));
    expect(lim).toHaveBeenCalledTimes(1);
  });
  it("單次上限：超過 12 則只處理前 12 則，並提示再執行一次", async () => {
    const classifyDepth = vi.fn(async () => ({ depth: "快讀" }));
    const { db, d } = setup({ classifyDepth });
    for (let i = 0; i < 15; i++) add(db, {});
    await send(db, d, msg("/backfill_depth"));
    expect(classifyDepth).toHaveBeenCalledTimes(12);
    expect(d.sent.at(-1).text).toContain("還有 3 則沒補標");
    await send(db, d, msg("/backfill_depth"));
    expect(classifyDepth).toHaveBeenCalledTimes(15);
    await send(db, d, msg("/backfill_depth"));
    expect(d.sent.at(-1).text).toContain("沒有需要補標");
  });
  it("Notion 有欄位時一併寫入（欄位檢查只做一次）", async () => {
    const supported = vi.fn(async () => true), setDepth = vi.fn(async () => {});
    const { db, d } = setup({ classifyDepth: async () => ({ depth: "深讀" }), depthSupported: supported, setDepth });
    add(db, { page: "p1" }); add(db, { page: "p2" });
    await send(db, d, msg("/backfill_depth"));
    expect(supported).toHaveBeenCalledTimes(1); expect(setDepth).toHaveBeenCalledTimes(2);
  });
});

describe("週日彙整", () => {
  const now = new Date();
  const ev = (db, id, type, source, at = now.toISOString()) => db.raw.prepare("INSERT INTO events (user_id,item_id,type,source,created_at) VALUES (42,?,?,?,?)").run(id, type, source, at);
  it("快讀有下文率只算快讀；深讀待讀數與進行中清單", async () => {
    const db = makeDb();
    const q1 = add(db, { depth: "快讀", at: now.toISOString(), status: "閱讀完畢" }), q2 = add(db, { at: now.toISOString() });
    const d1 = add(db, { depth: "深讀", at: now.toISOString(), status: "閱讀完畢" }), d2 = add(db, { depth: "深讀", title: "進行中那則", prog: now.toISOString() });
    ev(db, q1, "done", "daily"); ev(db, d1, "done", "deep");
    const t = await buildDigest(db);
    expect(t).toContain("⚡ 快讀本週有下文率：50%（看完＋放生 1／新增 2）");
    expect(t).toContain("📖 深讀：待讀 1 則");
    expect(t).toContain("進行中：\n• 進行中那則");
    expect(t).toContain("待閱讀 2 則（比上週 +1）"); // 本週新增 3（d2 建立時間較早）− done 2
    expect(d2).toBeGreaterThan(0); expect(q2).toBeGreaterThan(0);
  });
  it("深讀時段：有挑而且挑中項目都有下文的時段數", async () => {
    const db = makeDb();
    const day = (k) => new Date(now.getTime() - k * 86400000).toISOString();
    const a = add(db, { depth: "深讀" }), b = add(db, { depth: "深讀" }), c = add(db, { depth: "深讀" });
    ev(db, a, "picked", "deep", day(3)); ev(db, a, "done", "deep", day(2)); // 時段 1：有下文
    ev(db, b, "picked", "deep", day(1)); ev(db, c, "picked", "deep", day(1)); ev(db, b, "released", "deep", day(0)); // 時段 2：c 沒下文
    ev(db, c, "picked", "read", day(1)); // /read 挑的不算時段
    const s = await dbm.deepSessionStats(db, day(7), (dt) => dt.toISOString().slice(0, 10));
    expect(s).toEqual({ sessions: 2, followed: 1 });
    expect(await buildDigest(db)).toContain("本週有挑的時段 2 個，其中挑中的都有下文 1 個");
  });
  it("沒有深讀時：進行中顯示無", async () => {
    const t = await buildDigest(makeDb());
    expect(t).toContain("進行中：無"); expect(t).toContain("待讀 0 則");
  });
});
