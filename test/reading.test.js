import { describe, it, expect, vi, afterEach } from "vitest";
import { handleUpdate } from "../src/handler.js";
import { runScheduled } from "../src/scheduled.js";
import { setNotionStatus, syncFromNotion } from "../src/notion.js";
import { formatReading } from "../src/telegram.js";
import { buildDigest } from "../src/digest.js";
import { formatPush } from "../src/reading.js";
import * as dbm from "../src/db.js";
import { COPY } from "../src/copy.js";
import { makeDb, makeDeps, ENV, msg, spyEdit, AT } from "./helpers.js";

let n = 0;
function add(db, o = {}) {
  n++;
  db.raw.prepare("INSERT INTO items (chat_id,message_id,src_key,url,original_url,title,one_liner,key_points,list_items,cautions,selected_tag,importance,platform,status,notion_page_id,created_at,last_pushed_at) VALUES (42,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(n, "k" + n, o.url ?? `https://x.y/${n}`, o.url ?? `https://x.y/${n}`, o.title ?? `標題${n}`, "一句話", JSON.stringify(o.kp ?? ["p1", "p2", "p3", "p4"]), JSON.stringify(o.li ?? []), JSON.stringify(o.ca ?? []), "AI 新聞", o.imp ?? "中", "IG", o.status ?? "已歸檔", o.page ?? `aaaa${n}-bbbb`, o.at ?? `2026-01-0${(n % 9) + 1}T00:00:00Z`, o.pushed ?? null);
  const id = db.raw.prepare("SELECT id FROM items WHERE src_key=?").get("k" + n).id;
  db.raw.prepare("UPDATE items SET depth=?, depth_rubric=?, in_progress_at=? WHERE id=?").run(o.depth === undefined ? "短讀" : o.depth, o.rubric ?? 3, o.prog ?? null, id);
  return id;
}
const events = (db) => db.raw.prepare("SELECT * FROM events ORDER BY id").all();
const pushCb = (data, mid, reply_markup) => ({ callback_query: { id: "c1", from: { id: 42 }, data, message: { message_id: mid, chat: { id: 42 }, reply_markup } } });
const row = (db, id) => db.raw.prepare("SELECT * FROM items WHERE id=?").get(id);
const cb = (data, mid = 500) => ({ callback_query: { id: "c1", from: { id: 42 }, data, message: { message_id: mid, chat: { id: 42 } } } });
const setup = () => { const db = makeDb(), d = makeDeps(); d.answers = []; d.tg.answerCallback = async (_i, t) => d.answers.push(t); d.edits = []; spyEdit(d, async (c, m, t) => d.edits.push({ m, t })); d.marks = []; d.tg.editReplyMarkup = async (c, m, k) => d.marks.push({ m, k }); return { db, d }; };
afterEach(() => vi.unstubAllGlobals());

describe("排序與推播", () => {
  it("最久沒推過 → 重要度 → 最早收藏", async () => {
    const db = makeDb();
    const lowOld = add(db, { imp: "低", at: "2025-01-01T00:00:00Z" });
    const midPushed = add(db, { imp: "中", pushed: "2026-02-01T00:00:00Z", at: "2025-01-01T00:00:00Z" });
    const midNever = add(db, { imp: "中", at: "2026-03-01T00:00:00Z" });
    const highB = add(db, { imp: "高", pushed: "2026-05-01T00:00:00Z", at: "2025-01-01T00:00:00Z" });
    const highA = add(db, { imp: "高", pushed: "2026-04-01T00:00:00Z", at: "2026-01-01T00:00:00Z" });
    const order = [];
    for (let i = 0; i < 5; i++) { const it = await dbm.nextToRead(db); order.push(it.id); db.raw.prepare("UPDATE items SET status='閱讀完畢' WHERE id=?").run(it.id); }
    expect(order).toEqual([midNever, lowOld, midPushed, highA, highB]);
  });
  it("三則高重要度先推過後，低重要度的免費課程資源和中重要度項目下一輪會出現", async () => {
    const { db, d } = setup();
    const high = Array.from({ length: 3 }, () => add(db, { imp: "高", at: "2026-01-01T00:00:00Z" }));
    const resource = add(db, { imp: "低", title: "免費課程清單" });
    db.raw.prepare("UPDATE items SET content_type='資源清單' WHERE id=?").run(resource);
    const mid = add(db, { imp: "中" });
    const pushed = (m) => m.extra.reply_markup.inline_keyboard.flat().filter((b) => b.callback_data.startsWith("sk:")).map((b) => b.callback_data);
    await runScheduled({ scheduledTime: AT.daily }, ENV(db), d);
    await runScheduled({ scheduledTime: AT.daily }, ENV(db), d);
    expect(pushed(d.sent[0])).toEqual(high.map((id) => `sk:${id}`));
    expect(pushed(d.sent[1])).toEqual([mid, resource, high[0]].map((id) => `sk:${id}`));
  });
  it("同重要度同未推過：收藏最早的先", async () => {
    const db = makeDb();
    const late = add(db, { at: "2026-03-01T00:00:00Z" }), early = add(db, { at: "2026-01-01T00:00:00Z" });
    expect((await dbm.nextToReadList(db, 3)).map((r) => r.id)).toEqual([early, late]);
  });
  it("每日 cron 一則訊息推 3 則（依排序）、每則三顆按鈕、寫 last_pushed_at／push_message_id／pushed 事件，不發彙整", async () => {
    const { db, d } = setup();
    const low = add(db, { imp: "低" }), hi = add(db, { imp: "高" }), mid = add(db, { imp: "中" }), low2 = add(db, { imp: "低", at: "2027-01-01T00:00:00Z" });
    await runScheduled({ scheduledTime: AT.daily }, ENV(db), d);
    expect(d.sent).toHaveLength(1);
    const t = d.sent[0].text;
    expect(t).toMatch(/^（[^）]{2,6}）/);
    expect(t).toContain("3 則");
    expect(t.indexOf(row(db, hi).title)).toBeLessThan(t.indexOf(row(db, mid).title));
    expect(t.indexOf(row(db, mid).title)).toBeLessThan(t.indexOf(row(db, low).title));
    expect(t).not.toContain(row(db, low2).title);
    expect(t).not.toContain("指令：");
    const kb = d.sent[0].extra.reply_markup.inline_keyboard;
    expect(kb.map((r) => r.map((b) => b.callback_data))).toEqual([...[hi, mid, low].map((id) => [`rd:${id}:d`, `rr:${id}:d`, `sk:${id}`]), [hi, mid, low].map((id) => `ed:${id}:d`)]);
    expect(kb[0].map((b) => b.text)).toEqual(["1 ✅ 看完了", "1 🫳 放生", "1 ⏭ 下次再說"]);
    for (const id of [hi, mid, low]) { expect(row(db, id).last_pushed_at).toBeTruthy(); expect(row(db, id).push_message_id).toBe(101); }
    expect(row(db, low2).push_message_id).toBeNull();
    expect(events(db).filter((e) => e.type === "pushed").map((e) => [e.item_id, e.source, e.user_id])).toEqual([[hi, "daily", 42], [mid, "daily", 42], [low, "daily", 42]]);
  });
  it("待讀不到 3 則：有幾則送幾則", async () => {
    const { db, d } = setup();
    add(db); add(db);
    await runScheduled({ scheduledTime: AT.daily }, ENV(db), d);
    expect(d.sent[0].text).toMatch(/^（[^）]{2,6}）.*2 則/);
    expect(d.sent[0].extra.reply_markup.inline_keyboard).toHaveLength(3); // 2 則各一列＋編輯列
  });
  it("新推播讓舊推播卡失效", async () => {
    const { db, d } = setup();
    const a = add(db, { imp: "高" }); add(db); add(db); add(db);
    await runScheduled({ scheduledTime: AT.daily }, ENV(db), d); // 101
    await runScheduled({ scheduledTime: AT.daily }, ENV(db), d); // 102
    expect(db.raw.prepare("SELECT COUNT(*) c FROM items WHERE push_message_id=101").get().c).toBe(0);
    expect(db.raw.prepare("SELECT COUNT(*) c FROM items WHERE push_message_id=102").get().c).toBe(3);
    await handleUpdate(cb(`sk:${a}`, 101), ENV(db), d);
    expect(d.answers.at(-1)).toContain("過期");
  });
  it("沒有待閱讀就不發訊息", async () => {
    const { db, d } = setup();
    add(db, { status: "閱讀完畢" }); add(db, { status: "待確認", at: new Date().toISOString() });
    await runScheduled({ scheduledTime: AT.daily }, ENV(db), d);
    expect(d.sent).toHaveLength(0);
  });
  it("週日 cron 只做彙整（不推導讀卡）", async () => {
    const { db, d } = setup();
    add(db);
    d.tg.setMyCommands = vi.fn(async () => true);
    await runScheduled({ scheduledTime: AT.weekly }, ENV(db), d);
    expect(d.sent).toHaveLength(1);
    expect(d.sent[0].text).toMatch(/^（[^）]{2,6}）/); // 沒有處理過的週 → 低能量週文案
    expect(d.sent[0].text).not.toContain("待閱讀");
    expect(d.tg.setMyCommands).toHaveBeenCalled();
    expect(row(db, 1).push_message_id).toBeNull();
  });
});

describe("導讀卡", () => {
  it("包含標題、標籤｜平台、時長與重要度理由、重點、清單、注意、截斷警示、連結", () => {
    const t = formatReading({ title: "T", selected_tag: "AI 新聞", importance: "高", importance_reason: "對應求職面試準備", depth: "中讀", est_minutes: 9, platform: "IG", one_liner: "一句", key_points: '["a","b","c","d"]', list_items: '["s1","s2"]', cautions: '["c1"]', is_truncated: 1, original_url: "https://u.v/x" });
    for (const k of ["T", "AI 新聞｜IG", "⏱ 約 9 分鐘・⏱中讀｜重要度：高 (對應求職面試準備)", "一句", "• d", "1. s1", "2. s2", "注意事項", "• c1", "原文被截斷", "https://u.v/x"]) expect(t).toContain(k);
    const t2 = formatReading({ title: "T", key_points: "[]", list_items: "[]", cautions: "[]" });
    expect(t2).not.toContain("清單／步驟"); expect(t2).not.toContain("注意事項");
  });
  it("每日推播卡 3 則都很長：整則 ≤ 4096，三則標題與連結都在", () => {
    const long = (i) => ({ id: i, title: `T${i}`, one_liner: "長".repeat(3000), key_points: JSON.stringify(["k".repeat(2000)]), original_url: `https://u.v/${i}` });
    const t = formatPush([long(1), long(2), long(3)]);
    expect(t.length).toBeLessThanOrEqual(4096);
    for (const i of [1, 2, 3]) { expect(t).toContain(`${i}. ⚡ T${i}`); expect(t).toContain(`https://u.v/${i}`); }
  });
  it("超過 4096 字截斷並附 Notion 提示，連結保留", () => {
    const t = formatReading({ title: "T", key_points: JSON.stringify(Array(200).fill("很長的重點".repeat(10))), list_items: "[]", cautions: "[]", original_url: "https://u.v/x" });
    expect(t.length).toBeLessThanOrEqual(4096);
    expect(t).toContain("完整內容請在 Notion 看");
    expect(t).toContain("https://u.v/x");
  });
});

describe("看完了", () => {
  it("/read 卡成功：先呼叫 Notion（閱讀完畢），再改 D1，卡片改已看完並保留連結按鈕；寫 done/read 事件", async () => {
    const { db, d } = setup();
    const id = add(db, { page: "page-1" });
    d.setStatus = vi.fn(async () => {});
    await handleUpdate(cb(`rd:${id}:r`), ENV(db), d);
    expect(d.setStatus).toHaveBeenCalledWith(expect.anything(), "page-1", "閱讀完畢");
    const r = row(db, id);
    expect(r.status).toBe("閱讀完畢"); expect(r.read_at).toBeTruthy();
    expect(d.edits[0].t).toMatch(/^（[^）]{2,6}）/);
    expect(d.edits[0].t).toContain(row(db, id).title);
    expect(d.marks[0].k.inline_keyboard[0].map((b) => b.text)).toEqual(["在 Notion 開啟", "原始貼文"]);
    expect(events(db).map((e) => [e.item_id, e.type, e.source])).toEqual([[id, "done", "read"]]);
    await handleUpdate(cb(`rd:${id}:r`), ENV(db), d); // 舊按鈕
    expect(d.answers.at(-1)).toBe("這筆已經讀完了");
    expect(events(db)).toHaveLength(1);
  });
  it("Notion 失敗：D1 不改、不寫事件、白話告知、可再按", async () => {
    const { db, d } = setup();
    const id = add(db);
    d.setStatus = vi.fn(async () => { throw Object.assign(new Error("boom"), { status: 500 }); });
    await handleUpdate(cb(`rd:${id}:r`), ENV(db), d);
    expect(row(db, id).status).toBe("已歸檔"); expect(row(db, id).read_at).toBeNull();
    expect(d.sent.at(-1).text).toContain("再按一次「✅ 看完了」");
    expect(events(db)).toHaveLength(0);
    d.setStatus = vi.fn(async () => {});
    await handleUpdate(cb(`rd:${id}:r`), ENV(db), d);
    expect(row(db, id).status).toBe("閱讀完畢");
  });
  it.each([
    ["rd", 400, "validation_error", "Can't edit block that is archived.", "閱讀完畢", "done"],
    ["rr", 404, "object_not_found", "Could not find page with ID.", "已放生", "released"],
    ["rb", 400, "validation_error", "Cannot update a page that is in the trash.", "已歸檔", "revived"],
  ])("%s 遇到 Notion %s 的失效頁面會改 D1 狀態並移除 Notion 連結", async (kind, httpStatus, code, message, status, event) => {
    const { db, d } = setup();
    const id = add(db, { status: kind === "rb" ? "已放生" : "已歸檔", page: "stale-page", prog: kind === "rb" ? null : "2026-01-01" });
    db.raw.prepare("UPDATE items SET notion_url=? WHERE id=?").run("https://www.notion.so/stale-page", id);
    const fetch = vi.fn(async () => Response.json({ code, message }, { status: httpStatus }));
    vi.stubGlobal("fetch", fetch);
    d.setStatus = setNotionStatus;
    await handleUpdate(cb(`${kind}:${id}:r`), ENV(db), d);
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/v1/pages/stale-page"), expect.objectContaining({ method: "PATCH" }));
    expect(row(db, id)).toMatchObject({ status, notion_page_id: null, notion_url: null, in_progress_at: null });
    expect(events(db)).toMatchObject([{ item_id: id, type: event }]);
    const markup = kind === "rb" ? d.sent.at(-1).extra.reply_markup : d.marks[0].k;
    expect(markup.inline_keyboard.flat().map((b) => b.text)).toEqual(["原始貼文"]);
    const synced = await dbm.applyNotionStates(db, new Map([["stale-page", "已歸檔"]]));
    expect(synced.active).toBe(0);
    expect(row(db, id).status).toBe(status);
  });
  it("Notion 400 若只是欄位驗證錯誤，保留 D1 與 Notion 連結以便重試", async () => {
    const { db, d } = setup();
    const id = add(db, { page: "page-1" });
    d.setStatus = vi.fn(async () => { throw Object.assign(new Error("Invalid select property."), { status: 400 }); });
    await handleUpdate(cb(`rd:${id}:r`), ENV(db), d);
    expect(row(db, id)).toMatchObject({ status: "已歸檔", notion_page_id: "page-1" });
    expect(events(db)).toHaveLength(0);
  });
  it("已取消的舊按鈕只回提示", async () => {
    const { db, d } = setup();
    const id = add(db, { status: "已取消" });
    d.setStatus = vi.fn();
    await handleUpdate(cb(`rd:${id}`), ENV(db), d);
    expect(d.setStatus).not.toHaveBeenCalled();
    expect(d.answers.at(-1)).toBe("這筆已取消收藏");
  });
  it("推播卡上看完：只換掉該則那一列，其他兩則按鈕保留；事件 source=daily", async () => {
    const { db, d } = setup();
    const ids = [add(db, { imp: "高" }), add(db, { imp: "中" }), add(db, { imp: "低" })];
    await runScheduled({ scheduledTime: AT.daily }, ENV(db), d);
    const kb = d.sent[0].extra.reply_markup;
    await handleUpdate(pushCb(`rd:${ids[1]}:d`, 101, kb), ENV(db), d);
    expect(row(db, ids[1]).status).toBe("閱讀完畢");
    expect(row(db, ids[1]).push_message_id).toBeNull();
    expect(d.edits).toHaveLength(0); // 不改整則訊息文字
    const next = d.marks.at(-1).k.inline_keyboard;
    expect(next[1]).toEqual([{ text: "2 ✅ 已看完", callback_data: "nop" }]);
    expect(next[0]).toEqual(kb.inline_keyboard[0]); expect(next[2]).toEqual(kb.inline_keyboard[2]);
    expect(events(db).filter((e) => e.type === "done").map((e) => e.source)).toEqual(["daily"]);
    await handleUpdate(cb("nop", 101), ENV(db), d); // 結果按鈕不做事
    expect(d.sent).toHaveLength(1);
  });
});

describe("放生與救回", () => {
  it("推播卡放生：先 Notion 放生，成功才改 D1 已放生；事件 released/daily", async () => {
    const { db, d } = setup();
    const a = add(db, { page: "pg-a" }), b = add(db);
    await runScheduled({ scheduledTime: AT.daily }, ENV(db), d);
    const calls = [];
    d.setStatus = vi.fn(async (_e, p, st) => { calls.push([p, st, row(db, a).status]); });
    await handleUpdate(pushCb(`rr:${a}:d`, 101, d.sent[0].extra.reply_markup), ENV(db), d);
    expect(calls).toEqual([["pg-a", "已放生", "已歸檔"]]); // 呼叫 Notion 時 D1 還沒改
    expect(row(db, a).status).toBe("已放生"); expect(row(db, a).read_at).toBeNull();
    expect(d.marks.at(-1).k.inline_keyboard[0]).toEqual([{ text: "1 🫳 已放生", callback_data: "nop" }]);
    expect(row(db, b).status).toBe("已歸檔");
    expect(events(db).filter((e) => e.type === "released").map((e) => [e.item_id, e.source])).toEqual([[a, "daily"]]);
    // 放生後不再出現在推播與 /read 計數
    expect((await dbm.nextToReadList(db, 3)).map((r) => r.id)).toEqual([b]);
  });
  it("放生 Notion 失敗：維持已歸檔並提示重試", async () => {
    const { db, d } = setup();
    const a = add(db);
    d.setStatus = vi.fn(async () => { throw Object.assign(new Error("x"), { status: 502 }); });
    await handleUpdate(cb(`rr:${a}:r`), ENV(db), d);
    expect(row(db, a).status).toBe("已歸檔");
    expect(d.sent.at(-1).text).toContain("再按一次「🫳 放生」");
    expect(events(db)).toHaveLength(0);
  });
  it("只能從已歸檔放生", async () => {
    const { db, d } = setup();
    const r = add(db, { status: "閱讀完畢" }), p = add(db, { status: "待確認" });
    d.setStatus = vi.fn();
    await handleUpdate(cb(`rr:${r}:r`), ENV(db), d);
    await handleUpdate(cb(`rr:${p}:r`), ENV(db), d);
    expect(d.setStatus).not.toHaveBeenCalled();
    expect(row(db, r).status).toBe("閱讀完畢"); expect(row(db, p).status).toBe("待確認");
  });
  it("/read 已放生清單：最近放生在前；點選救回（先 Notion 已歸檔，再改 D1）；事件 revived/read", async () => {
    const { db, d } = setup();
    const a = add(db, { title: "先放生", page: "pg-a" }), b = add(db, { title: "後放生" });
    add(db, { imp: "高" });
    await handleUpdate(cb(`rr:${a}:r`), ENV(db), d);
    await new Promise((r) => setTimeout(r, 2));
    await handleUpdate(cb(`rr:${b}:r`), ENV(db), d);
    await handleUpdate(msg("/read"), ENV(db), d);
    const menu = d.sent.at(-1).extra.reply_markup.inline_keyboard;
    expect(menu[1]).toEqual([{ text: "🫳 已放生 (2)", callback_data: "rx" }]);
    await handleUpdate(cb("rx", d.sent.at(-1).message_id), ENV(db), d);
    const list = d.sent.at(-1);
    expect(list.text.indexOf("後放生")).toBeLessThan(list.text.indexOf("先放生"));
    expect(list.extra.reply_markup.inline_keyboard.map((r) => r[0].callback_data)).toEqual([`rb:${b}`, `rb:${a}`, "rt"]);
    d.setStatus = vi.fn(async () => {});
    await handleUpdate(cb(`rb:${a}`), ENV(db), d);
    expect(d.setStatus).toHaveBeenCalledWith(expect.anything(), "pg-a", "已歸檔");
    expect(row(db, a).status).toBe("已歸檔");
    expect(d.sent.at(-1).text).toContain("已救回待閱讀");
    expect(events(db).filter((e) => e.type === "revived").map((e) => [e.item_id, e.source])).toEqual([[a, "read"]]);
    await handleUpdate(cb(`rb:${a}`), ENV(db), d); // 再按一次
    expect(d.answers.at(-1)).toBe("這筆已經在待閱讀了");
  });
  it("救回 Notion 失敗：維持已放生", async () => {
    const { db, d } = setup();
    const a = add(db, { status: "已放生" });
    d.setStatus = vi.fn(async () => { throw Object.assign(new Error("x"), { status: 500 }); });
    await handleUpdate(cb(`rb:${a}`), ENV(db), d);
    expect(row(db, a).status).toBe("已放生");
    expect(d.sent.at(-1).text).toContain("還是放生狀態");
  });
  it("/read：沒有待閱讀但有放生，仍顯示選單；都沒有才回提示", async () => {
    const { db, d } = setup();
    add(db, { status: "已放生" });
    await handleUpdate(msg("/read"), ENV(db), d);
    expect(d.sent[0].extra.reply_markup.inline_keyboard[1][0].text).toBe("🫳 已放生 (1)");
    await handleUpdate(cb("rx", d.sent[0].message_id), ENV(makeDb()), d);
    expect(d.sent[0].text).toBe(COPY.msg.releasedNone);
    expect(d.sent[0].extra.reply_markup.inline_keyboard.flat()).toEqual([{ text: "⬅️ 返回", callback_data: "rt" }]);
  });
});

describe("下次再說", () => {
  it("推播卡：只更新 last_pushed_at、不補推下一則；該列換成結果；事件 snoozed/daily", async () => {
    const { db, d } = setup();
    const a = add(db, { imp: "高", at: "2025-01-01T00:00:00Z" }), b = add(db, { imp: "高", at: "2025-02-01T00:00:00Z" });
    await runScheduled({ scheduledTime: AT.daily }, ENV(db), d);
    const before = row(db, a).last_pushed_at;
    await new Promise((r) => setTimeout(r, 2));
    await handleUpdate(pushCb(`sk:${a}`, 101, d.sent[0].extra.reply_markup), ENV(db), d);
    expect(row(db, a).status).toBe("已歸檔");
    expect(row(db, a).push_message_id).toBeNull();
    expect(row(db, a).last_pushed_at > before).toBe(true);
    expect(d.sent).toHaveLength(1); // 不補推
    expect(d.marks.at(-1).k.inline_keyboard[0]).toEqual([{ text: "1 ⏭ 下次再說", callback_data: "nop" }]);
    expect(row(db, b).push_message_id).toBe(101); // 同卡另一則仍可按
    expect((await dbm.nextToReadList(db, 3)).map((r) => r.id)).toEqual([b, a]);
    expect(events(db).filter((e) => e.type === "snoozed").map((e) => [e.item_id, e.source])).toEqual([[a, "daily"]]);
    await handleUpdate(cb(`sk:${a}`, 101), ENV(db), d); // 同一列再按
    expect(d.answers.at(-1)).toContain("過期");
    expect(events(db).filter((e) => e.type === "snoozed")).toHaveLength(1);
  });
  it("舊推播卡（訊息不符）只回提示、不改資料", async () => {
    const { db, d } = setup();
    const a = add(db);
    await runScheduled({ scheduledTime: AT.daily }, ENV(db), d);
    const snap = JSON.stringify(row(db, a));
    await handleUpdate(cb(`sk:${a}`, 999), ENV(db), d);
    expect(d.answers.at(-1)).toContain("過期");
    expect(JSON.stringify(row(db, a))).toBe(snap);
  });
  it("/read 展開的卡：不改資料，回到該級清單；記 snoozed/read 事件", async () => {
    const { db, d } = setup();
    const a = add(db, { imp: "高" });
    await handleUpdate(cb(`rv:${a}`), ENV(db), d);
    expect(row(db, a).last_pushed_at).toBeNull(); expect(row(db, a).push_message_id).toBeNull();
    const kb = d.sent[0].extra.reply_markup.inline_keyboard;
    expect(kb[0].map((b) => b.text)).toEqual(["✅ 看完了", "🫳 放生", "⏭ 下次再說"]);
    expect(kb[0][2].callback_data).toBe(`sb:高:${a}`);
    const snapshot = JSON.stringify(db.raw.prepare("SELECT * FROM items").all());
    await handleUpdate(cb(kb[0][2].callback_data), ENV(db), d);
    expect(d.sent.at(-1).text).toContain("高");
    expect(JSON.stringify(db.raw.prepare("SELECT * FROM items").all())).toBe(snapshot);
    expect(events(db).map((e) => [e.item_id, e.type, e.source])).toEqual([[a, "snoozed", "read"]]);
    await handleUpdate(cb("sb:高"), ENV(db), d); // 舊版按鈕（無 id）仍可返回清單
    expect(d.sent.at(-1).text).toContain("高");
  });
});

describe("/read", () => {
  it("全部為 0", async () => {
    const { db, d } = setup();
    add(db, { status: "待確認" });
    await handleUpdate(msg("/read"), ENV(db), d);
    expect(d.sent[0].text).toBe(COPY.persona.readEmpty);
  });
  it("選時長、重要度、開卡與返回都原地編輯同一則訊息", async () => {
    const { db, d } = setup();
    const ids = []; for (let i = 0; i < 7; i++) ids.push(add(db, { imp: "高", title: `H${i}`, at: `2026-01-0${7 - i}T00:00:00Z` }));
    add(db, { imp: "低" }); add(db, { imp: "中", status: "閱讀完畢" });
    await handleUpdate(msg("/read"), ENV(db), d);
    const list = d.sent[0];
    const keyboard = () => list.extra.reply_markup.inline_keyboard;
    const press = (data) => handleUpdate(cb(data, list.message_id), ENV(db), d);
    const back = () => press(keyboard().at(-1)[0].callback_data);
    expect(keyboard()[0].map((b) => b.text)).toEqual(["⚡ 短讀 (8)", "⏱ 中讀 (0)", "📖 長讀 (0)"]);
    expect(keyboard()[1].map((b) => b.text)).toEqual(["🫳 已放生 (0)"]);
    await press("rt:s");
    expect(keyboard()[0].map((b) => b.text)).toEqual(["高 (7)", "中 (0)", "低 (1)"]);
    await press("rl:s:高");
    expect(keyboard()).toHaveLength(7); // 5 則＋下一頁＋返回
    expect(list.text).toContain("第 1／2 頁，共 7 則");
    expect(list.text.indexOf("H6")).toBeLessThan(list.text.indexOf("H5")); // 最早（i=6 日期最早）在前
    await press(keyboard()[0][0].callback_data);
    expect(list.text).toContain("📖 H6");
    expect(keyboard()[0][0].callback_data).toMatch(new RegExp(`^rd:${ids[6]}:`));
    await press(keyboard()[0][2].callback_data);
    expect(list.text).toContain("第 1／2 頁");
    await back();
    expect(list.text).toContain("要讀哪一級");
    await back();
    expect(keyboard()[0][0].text).toBe("⚡ 短讀 (8)");
    expect(d.sent).toHaveLength(1);
    expect(d.edits.every((e) => e.m === list.message_id)).toBe(true);
  });

  it("有進行中時首層可直接繼續讀，同級較新的進行中項目也置頂", async () => {
    const { db, d } = setup();
    add(db, { title: "較舊收藏", depth: "長讀", at: "2026-01-01T00:00:00Z" });
    const current = add(db, { title: "正在啃的文章", depth: "長讀", at: "2026-01-02T00:00:00Z", prog: "2026-02-01T00:00:00Z" });
    await handleUpdate(msg("/read"), ENV(db), d);
    const m = d.sent[0];
    const keyboard = () => m.extra.reply_markup.inline_keyboard;
    const press = (data) => handleUpdate(cb(data, m.message_id), ENV(db), d);
    expect(keyboard()[0][0].text).toBe("🚧 繼續讀 (1)");
    await press(keyboard()[0][0].callback_data);
    expect(m.text).toContain("正在啃的文章");
    expect(m.text).not.toContain("較舊收藏");
    await press(keyboard()[0][0].callback_data);
    expect(m.text).toContain("📖 正在啃的文章");
    expect(m.text).toContain("進行中");
    await press(keyboard()[0][2].callback_data);
    expect(m.text).toContain("🚧 進行中的收藏");
    expect(row(db, current).in_progress_at).toBe("2026-02-01T00:00:00Z");
    await press(keyboard().at(-1)[0].callback_data);
    await press("rt:l");
    await press("rl:l:中");
    expect(m.text).toContain("1. 🚧 正在啃的文章\n2. 較舊收藏");
    expect(d.sent).toHaveLength(1);
  });

  it("原地編輯失敗時另送可操作的選單，空清單也能返回", async () => {
    const { db, d } = setup();
    add(db, { imp: "高", depth: "短讀" });
    await handleUpdate(msg("/read"), ENV(db), d);
    const edit = d.tg.editText;
    d.tg.editText = vi.fn().mockRejectedValueOnce(new Error("訊息已被刪除")).mockImplementation(edit);
    await handleUpdate(cb("rt:s", d.sent[0].message_id), ENV(db), d);
    expect(d.sent).toHaveLength(2);
    const menu = d.sent[1];
    const press = (data) => handleUpdate(cb(data, menu.message_id), ENV(db), d);
    await press("rl:s:低");
    expect(menu.text).toContain("目前沒有待閱讀的收藏");
    await press(menu.extra.reply_markup.inline_keyboard.at(-1)[0].callback_data);
    expect(menu.text).toContain("要讀哪一級");
    expect(d.sent).toHaveLength(2);
  });
});

describe("彙整", () => {
  it("含閱讀完畢（✅）與待閱讀筆數", async () => {
    const db = makeDb();
    add(db, { title: "讀完的", status: "閱讀完畢", at: new Date().toISOString() });
    add(db, { title: "沒讀的", at: new Date().toISOString() });
    db.raw.prepare("INSERT INTO events (user_id,item_id,type,source,created_at) VALUES (42,1,'done','read',?)").run(new Date().toISOString());
    const t = await buildDigest(db);
    expect(t).toContain("✅ 【中】讀完的");
    expect(t).toContain("沒讀的");
    expect(t).toContain("待閱讀 1 則");
  });
});

describe("彙整：有下文率與待讀增減", () => {
  const ev = (db, type, item = 1, at = new Date().toISOString()) => db.raw.prepare("INSERT INTO events (user_id,item_id,type,source,created_at) VALUES (42,?,?,?,?)").run(item, type, "daily", at);
  it("有下文率＝本週 done＋released ÷ 本週新增；待讀增減＝新增−done−released＋revived；放生項目標 🫳", async () => {
    const db = makeDb();
    const now = new Date().toISOString();
    add(db, { title: "新1", at: now }); add(db, { title: "新2", at: now }); add(db, { title: "新3", status: "閱讀完畢", at: now }); add(db, { title: "放掉的", status: "已放生", at: now });
    add(db, { title: "舊的", at: "2020-01-01T00:00:00Z" });
    ev(db, "done"); ev(db, "released"); ev(db, "released"); ev(db, "revived"); ev(db, "snoozed");
    ev(db, "done", 1, "2020-01-01T00:00:00Z"); // 上週以前的不算
    const t = await buildDigest(db);
    expect(t).toContain("本週有下文率：75%（看完＋放生 3／新增 4）");
    expect(t).toContain("待閱讀 3 則（比上週 +2）"); // 4 − 3 + 1
    expect(t).toContain("🫳 【中】放掉的");
    expect(t).toContain("✅ 【中】新3");
  });
  it("本週沒有新增：比率顯示 —，增減可為負", async () => {
    const db = makeDb();
    add(db, { at: "2020-01-01T00:00:00Z" });
    ev(db, "done"); ev(db, "released");
    const t = await buildDigest(db);
    expect(t).toContain("本週沒有新歸檔的項目");
    expect(t).toContain("本週有下文率：—（本週沒有新增；看完＋放生 2 則）");
    expect(t).toContain("待閱讀 1 則（比上週 -2）");
  });
});

describe("Notion 狀態同步", () => {
  // 模擬真實行為：回應只帶標題、不帶「狀態」；依 filter 的 select equals 篩選；分頁以 50 筆為一頁
  const page = (id, st) => ({ id, st, properties: { 標題: {} } });
  const stubNotion = (pages) => {
    const calls = [];
    vi.stubGlobal("fetch", vi.fn(async (_u, init) => {
      const b = JSON.parse(init.body); calls.push(b);
      const want = b.filter.select.equals;
      const all = pages.flat().filter((p) => p.st === want);
      const i = b.start_cursor ? Number(b.start_cursor) : 0, size = pages.length > 1 ? 1 : 100;
      const chunk = all.slice(i, i + size).map(({ id, properties }) => ({ id, properties }));
      return { ok: true, status: 200, json: async () => ({ results: chunk, has_more: i + size < all.length, next_cursor: String(i + size) }) };
    }));
    return calls;
  };
  const NE = (db) => ({ ...ENV(db), NOTION_TOKEN: "ntn_x", NOTION_DATA_SOURCE_ID: "ds" });
  it("雙向同步＋分頁；Notion 查不到的不改狀態", async () => {
    const db = makeDb();
    const read = add(db, { page: "aaaa-1" }), unread = add(db, { page: "bbbb-2", status: "閱讀完畢" }), gone = add(db, { page: "cccc-3" }), same = add(db, { page: "dddd-4" });
    const calls = stubNotion([[page("aaaa1", "閱讀完畢")], [page("bbbb-2", "已歸檔"), page("dddd4", "已歸檔")]]);
    const r = await syncFromNotion(NE(db), db);
    expect(calls).toHaveLength(4); // 已歸檔 2 頁＋閱讀完畢 1 頁＋放生 1 頁（空），分頁讀完
    expect(r).toMatchObject({ read: 1, unread: 1, restored: 0, notFound: 1, aborted: null });
    expect(row(db, read).status).toBe("閱讀完畢"); expect(row(db, read).read_at).toBeTruthy();
    expect(row(db, unread).status).toBe("已歸檔"); expect(row(db, unread).read_at).toBeNull();
    expect(row(db, gone).status).toBe("已歸檔"); // 查不到：不改
    expect(row(db, same).status).toBe("已歸檔");
  });
  it("id 格式差異：D1 無連字號／大寫，Notion 有連字號", async () => {
    const db = makeDb();
    const a = add(db, { page: "ABCDEF12-3456-7890-ABCD-EF1234567890" }), b = add(db, { page: "1234567890abcdef1234567890abcdef" });
    stubNotion([[page("abcdef12345678 90abcdef1234567890".replace(" ", ""), "閱讀完畢"), page("12345678-90ab-cdef-1234-567890abcdef", "閱讀完畢")]]);
    const r = await syncFromNotion(NE(db), db);
    expect(r.matched).toBe(2);
    expect(row(db, a).status).toBe("閱讀完畢"); expect(row(db, b).status).toBe("閱讀完畢");
  });
  it("回應不帶狀態屬性也能同步（狀態由查詢條件決定）；其他狀態的頁面略過", async () => {
    const db = makeDb();
    const a = add(db, { page: "aaaa-1" }), b = add(db, { page: "bbbb-2" }), c = add(db, { page: "cccc-3" });
    stubNotion([[page("aaaa1", "閱讀完畢"), page("bbbb2", undefined), page("cccc3", "其他")]]);
    const r = await syncFromNotion(NE(db), db);
    expect(r.aborted).toBe("low_match"); // 3 筆只對上 1 筆，整批放棄
    for (const id of [a, b, c]) expect(row(db, id).status).toBe("已歸檔");
  });
  it("放生比照閱讀完畢同步：Notion 放生 → D1 已放生；改回已歸檔 → 還原；事件 source=manual", async () => {
    const db = makeDb();
    const a = add(db, { page: "aaaa-1" }), b = add(db, { page: "bbbb-2", status: "已放生" }), c = add(db, { page: "cccc-3", status: "閱讀完畢" }), keep = add(db, { page: "dddd-4", status: "已放生" });
    stubNotion([[page("aaaa1", "放生"), page("bbbb2", "已歸檔"), page("cccc3", "放生"), page("dddd4", "放生")]]);
    const r = await syncFromNotion(NE(db), db);
    expect(r).toMatchObject({ released: 2, unread: 1, read: 0, aborted: null });
    expect(row(db, a).status).toBe("已放生"); expect(row(db, a).read_at).toBeNull();
    expect(row(db, b).status).toBe("已歸檔");
    expect(row(db, c).status).toBe("已放生"); expect(row(db, c).read_at).toBeNull();
    expect(row(db, keep).status).toBe("已放生");
    expect(events(db).map((e) => [e.item_id, e.type, e.source, e.user_id]).sort((x, y) => x[0] - y[0])).toEqual([[a, "released", "manual", 42], [b, "revived", "manual", 42], [c, "released", "manual", 42]]);
  });
  it("「放生」選項尚不存在（查詢回 400）：視為 0 筆，其餘照常同步", async () => {
    const db = makeDb();
    const a = add(db, { page: "aaaa-1" });
    vi.stubGlobal("fetch", vi.fn(async (_u, init) => {
      const want = JSON.parse(init.body).filter.select.equals;
      if (want === "放生") return { ok: false, status: 400, text: async () => "validation_error" };
      const results = want === "閱讀完畢" ? [{ id: "aaaa1" }] : [];
      return { ok: true, status: 200, json: async () => ({ results, has_more: false }) };
    }));
    const r = await syncFromNotion(NE(db), db);
    expect(r.aborted).toBeNull();
    expect(row(db, a).status).toBe("閱讀完畢");
  });
  it("「放生」查詢遇到 400 以外的錯誤：整批中止", async () => {
    const db = makeDb();
    const a = add(db, { page: "aaaa-1" });
    vi.stubGlobal("fetch", vi.fn(async (_u, init) => {
      const want = JSON.parse(init.body).filter.select.equals;
      if (want === "放生") return { ok: false, status: 500, text: async () => "err" };
      return { ok: true, status: 200, json: async () => ({ results: want === "閱讀完畢" ? [{ id: "aaaa1" }] : [], has_more: false }) };
    }));
    await expect(syncFromNotion(NE(db), db)).rejects.toThrow();
    expect(row(db, a).status).toBe("已歸檔");
  });
  it("0 筆：整批放棄，不改任何狀態", async () => {
    const db = makeDb(); const a = add(db, { page: "aaaa-1" }), b = add(db, { page: "bbbb-2", status: "閱讀完畢" });
    stubNotion([[]]);
    expect((await syncFromNotion(NE(db), db)).aborted).toBe("empty");
    expect(row(db, a).status).toBe("已歸檔"); expect(row(db, b).status).toBe("閱讀完畢");
  });
  it("比例過低（對上不到一半）：整批放棄", async () => {
    const db = makeDb(); const ids = [1, 2, 3, 4].map((i) => add(db, { page: `p${i}p-${i}` }));
    stubNotion([[page("p1p1", "閱讀完畢"), page("zzzz9", "閱讀完畢")]]); // 4 筆只對上 1
    expect((await syncFromNotion(NE(db), db)).aborted).toBe("low_match");
    for (const id of ids) expect(row(db, id).status).toBe("已歸檔");
  });
  it("已取消：沒 page id 的 /remove 項目不會被動；有 page id 且 Notion 明確回傳才還原", async () => {
    const db = makeDb();
    const removed = add(db, { status: "已取消", page: null }), mis = add(db, { status: "已取消", page: "aaaa-1" }), mis2 = add(db, { status: "已取消", page: "bbbb-2" }), gone = add(db, { status: "已取消", page: "cccc-3" });
    db.raw.prepare("UPDATE items SET notion_page_id=NULL WHERE id=?").run(removed);
    stubNotion([[page("aaaa1", "已歸檔"), page("bbbb2", "閱讀完畢"), page("unrelated", "已歸檔")]]);
    const r = await syncFromNotion(NE(db), db);
    expect(r.restored).toBe(2);
    expect(row(db, mis).status).toBe("已歸檔"); expect(row(db, mis).read_at).toBeNull();
    expect(row(db, mis2).status).toBe("閱讀完畢"); expect(row(db, mis2).read_at).toBeTruthy();
    expect(row(db, gone).status).toBe("已取消");
    expect(row(db, removed).status).toBe("已取消");
  });
  it("同步失敗：不改資料；/read 與推播照 D1 繼續", async () => {
    const { db, d } = setup();
    const id = add(db, { imp: "高" });
    d.sync = vi.fn(async () => { throw Object.assign(new Error("x"), { status: 500 }); });
    await handleUpdate(msg("/read"), ENV(db), d);
    expect(d.sync).toHaveBeenCalled();
    expect(d.sent[0].extra.reply_markup.inline_keyboard[0][0].text).toBe("⚡ 短讀 (1)");
    await runScheduled({ scheduledTime: AT.daily }, ENV(db), d);
    expect(d.sent).toHaveLength(2);
    expect(row(db, id).status).toBe("已歸檔");
  });
  it("查詢中途失敗不會把項目誤判為已刪除", async () => {
    const db = makeDb();
    const id = add(db, { page: "aaaa-1" });
    let i = 0;
    vi.stubGlobal("fetch", vi.fn(async () => (i++ === 0 ? { ok: true, status: 200, json: async () => ({ results: [], has_more: true, next_cursor: "1" }) } : { ok: false, status: 500, text: async () => "err" })));
    await expect(syncFromNotion(NE(db), db)).rejects.toThrow();
    expect(row(db, id).status).toBe("已歸檔");
  });
  it("同步時機：/weekly、週日 cron、每日推播前", async () => {
    const { db, d } = setup();
    d.sync = vi.fn(async () => {});
    await handleUpdate(msg("/weekly"), ENV(db), d);
    await runScheduled({ scheduledTime: AT.weekly }, ENV(db), d);
    await runScheduled({ scheduledTime: AT.daily }, ENV(db), d);
    expect(d.sync).toHaveBeenCalledTimes(3);
  });
});
