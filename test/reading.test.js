import { describe, it, expect, vi, afterEach } from "vitest";
import { handleUpdate } from "../src/handler.js";
import { runScheduled } from "../src/index.js";
import { syncFromNotion } from "../src/notion.js";
import { formatReading } from "../src/telegram.js";
import { buildDigest } from "../src/digest.js";
import * as dbm from "../src/db.js";
import { makeDb, makeDeps, ENV, msg } from "./helpers.js";

let n = 0;
function add(db, o = {}) {
  n++;
  db.raw.prepare("INSERT INTO items (chat_id,message_id,src_key,url,original_url,title,one_liner,key_points,list_items,cautions,selected_tag,importance,platform,status,notion_page_id,created_at,last_pushed_at) VALUES (42,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(n, "k" + n, o.url ?? `https://x.y/${n}`, o.url ?? `https://x.y/${n}`, o.title ?? `標題${n}`, "一句話", JSON.stringify(o.kp ?? ["p1", "p2", "p3", "p4"]), JSON.stringify(o.li ?? []), JSON.stringify(o.ca ?? []), "AI 新聞", o.imp ?? "中", "IG", o.status ?? "已歸檔", o.page ?? `aaaa${n}-bbbb`, o.at ?? `2026-01-0${(n % 9) + 1}T00:00:00Z`, o.pushed ?? null);
  return db.raw.prepare("SELECT id FROM items WHERE src_key=?").get("k" + n).id;
}
const row = (db, id) => db.raw.prepare("SELECT * FROM items WHERE id=?").get(id);
const cb = (data, mid = 500) => ({ callback_query: { id: "c1", from: { id: 42 }, data, message: { message_id: mid, chat: { id: 42 } } } });
const setup = () => { const db = makeDb(), d = makeDeps(); d.answers = []; d.tg.answerCallback = async (_i, t) => d.answers.push(t); d.edits = []; d.tg.editText = async (c, m, t) => d.edits.push({ m, t }); d.marks = []; d.tg.editReplyMarkup = async (c, m, k) => d.marks.push({ m, k }); return { db, d }; };
afterEach(() => vi.unstubAllGlobals());

describe("排序與推播", () => {
  it("重要度 → 最久沒推過 → 最早收藏", async () => {
    const db = makeDb();
    const lowOld = add(db, { imp: "低", at: "2025-01-01T00:00:00Z" });
    const midPushed = add(db, { imp: "中", pushed: "2026-02-01T00:00:00Z", at: "2025-01-01T00:00:00Z" });
    const midNever = add(db, { imp: "中", at: "2026-03-01T00:00:00Z" });
    const highB = add(db, { imp: "高", pushed: "2026-05-01T00:00:00Z", at: "2025-01-01T00:00:00Z" });
    const highA = add(db, { imp: "高", pushed: "2026-04-01T00:00:00Z", at: "2026-01-01T00:00:00Z" });
    const order = [];
    for (let i = 0; i < 5; i++) { const it = await dbm.nextToRead(db); order.push(it.id); db.raw.prepare("UPDATE items SET status='閱讀完畢' WHERE id=?").run(it.id); }
    expect(order).toEqual([highA, highB, midNever, midPushed, lowOld]);
  });
  it("同重要度同未推過：收藏最早的先", async () => {
    const db = makeDb();
    const late = add(db, { at: "2026-03-01T00:00:00Z" }), early = add(db, { at: "2026-01-01T00:00:00Z" });
    expect((await dbm.nextToRead(db)).id).toBe(early);
    expect((await dbm.nextToRead(db, early)).id).toBe(late);
  });
  it("每日 cron 只推一則、寫 last_pushed_at 與 push_message_id，不發彙整", async () => {
    const { db, d } = setup();
    const a = add(db, { imp: "高" }); add(db, { imp: "低" });
    await runScheduled({ cron: "0 0 * * *" }, ENV(db), d);
    expect(d.sent).toHaveLength(1);
    expect(d.sent[0].text).toContain(row(db, a).title);
    const r = row(db, a);
    expect(r.last_pushed_at).toBeTruthy();
    expect(r.push_message_id).toBe(101);
    expect(d.sent[0].text).not.toContain("指令：");
  });
  it("沒有待閱讀就不發訊息", async () => {
    const { db, d } = setup();
    add(db, { status: "閱讀完畢" }); add(db, { status: "待確認" });
    await runScheduled({ cron: "0 0 * * *" }, ENV(db), d);
    expect(d.sent).toHaveLength(0);
  });
  it("週日 cron 只做彙整（不推導讀卡）", async () => {
    const { db, d } = setup();
    add(db);
    d.tg.setMyCommands = vi.fn(async () => true);
    await runScheduled({ cron: "0 1 * * SUN" }, ENV(db), d);
    expect(d.sent).toHaveLength(1);
    expect(d.sent[0].text).toContain("待閱讀 1 則");
    expect(d.tg.setMyCommands).toHaveBeenCalled();
    expect(row(db, 1).push_message_id).toBeNull();
  });
});

describe("導讀卡", () => {
  it("包含標題、標籤｜重要度｜平台、重點、清單、注意、截斷警示、連結", () => {
    const t = formatReading({ title: "T", selected_tag: "AI 新聞", importance: "高", platform: "IG", one_liner: "一句", key_points: '["a","b","c","d"]', list_items: '["s1","s2"]', cautions: '["c1"]', is_truncated: 1, original_url: "https://u.v/x" });
    for (const k of ["T", "AI 新聞｜高｜IG", "一句", "• d", "1. s1", "2. s2", "注意事項", "• c1", "原文被截斷", "https://u.v/x"]) expect(t).toContain(k);
    const t2 = formatReading({ title: "T", key_points: "[]", list_items: "[]", cautions: "[]" });
    expect(t2).not.toContain("清單／步驟"); expect(t2).not.toContain("注意事項");
  });
  it("超過 4096 字截斷並附 Notion 提示，連結保留", () => {
    const t = formatReading({ title: "T", key_points: JSON.stringify(Array(200).fill("很長的重點".repeat(10))), list_items: "[]", cautions: "[]", original_url: "https://u.v/x" });
    expect(t.length).toBeLessThanOrEqual(4096);
    expect(t).toContain("完整內容請在 Notion 看");
    expect(t).toContain("https://u.v/x");
  });
});

describe("讀了", () => {
  it("成功：先呼叫 Notion，再改 D1，卡片改已讀完並保留連結按鈕", async () => {
    const { db, d } = setup();
    const id = add(db, { page: "page-1" });
    d.markRead = vi.fn(async () => {});
    await handleUpdate(cb(`rd:${id}`), ENV(db), d);
    expect(d.markRead).toHaveBeenCalledWith(expect.anything(), "page-1");
    const r = row(db, id);
    expect(r.status).toBe("閱讀完畢"); expect(r.read_at).toBeTruthy();
    expect(d.edits[0].t).toContain("✅ 已讀完");
    expect(d.marks[0].k.inline_keyboard[0].map((b) => b.text)).toEqual(["在 Notion 開啟", "原始貼文"]);
    await handleUpdate(cb(`rd:${id}`), ENV(db), d); // 舊按鈕
    expect(d.answers.at(-1)).toBe("這筆已經讀完了");
  });
  it("Notion 失敗：D1 不改、白話告知、可再按", async () => {
    const { db, d } = setup();
    const id = add(db);
    d.markRead = vi.fn(async () => { throw Object.assign(new Error("boom"), { status: 500 }); });
    await handleUpdate(cb(`rd:${id}`), ENV(db), d);
    expect(row(db, id).status).toBe("已歸檔"); expect(row(db, id).read_at).toBeNull();
    expect(d.sent.at(-1).text).toContain("再按一次");
    d.markRead = vi.fn(async () => {});
    await handleUpdate(cb(`rd:${id}`), ENV(db), d);
    expect(row(db, id).status).toBe("閱讀完畢");
  });
  it("已取消的舊按鈕只回提示", async () => {
    const { db, d } = setup();
    const id = add(db, { status: "已取消" });
    d.markRead = vi.fn();
    await handleUpdate(cb(`rd:${id}`), ENV(db), d);
    expect(d.markRead).not.toHaveBeenCalled();
    expect(d.answers.at(-1)).toBe("這筆已取消收藏");
  });
});

describe("略過", () => {
  it("推播卡略過：排到同級最後、原卡改已略過、立刻送下一則", async () => {
    const { db, d } = setup();
    const a = add(db, { imp: "高", at: "2025-01-01T00:00:00Z" }), b = add(db, { imp: "高", at: "2025-02-01T00:00:00Z" });
    await runScheduled({ cron: "0 0 * * *" }, ENV(db), d);
    expect(row(db, a).push_message_id).toBe(101);
    await handleUpdate(cb(`sk:${a}`, 101), ENV(db), d);
    expect(row(db, a).status).toBe("已歸檔");
    expect(row(db, a).push_message_id).toBeNull();
    expect(d.edits[0].t).toContain("⏭ 已略過");
    expect(d.sent).toHaveLength(2);
    expect(d.sent[1].text).toContain(row(db, b).title);
    expect(row(db, b).push_message_id).toBe(102);
    expect((await dbm.nextToRead(db, b)).id).toBe(a);
  });
  it("只剩一則：回沒有其他待閱讀的了", async () => {
    const { db, d } = setup();
    const a = add(db);
    await runScheduled({ cron: "0 0 * * *" }, ENV(db), d);
    await handleUpdate(cb(`sk:${a}`, 101), ENV(db), d);
    expect(d.sent.at(-1).text).toBe("沒有其他待閱讀的了。");
  });
  it("舊推播卡只回提示，不連送", async () => {
    const { db, d } = setup();
    const a = add(db, { imp: "高" }); add(db, { imp: "中" }); add(db, { imp: "低" });
    await runScheduled({ cron: "0 0 * * *" }, ENV(db), d); // 卡 101 = a
    await handleUpdate(cb(`sk:${a}`, 101), ENV(db), d);    // 送出下一則 102
    const before = d.sent.length;
    await handleUpdate(cb(`sk:${a}`, 101), ENV(db), d);    // 再按舊卡
    expect(d.sent).toHaveLength(before);
    expect(d.answers.at(-1)).toContain("過期");
    // 比最新卡更舊的、另一則的推播卡
    const second = row(db, a + 1);
    await handleUpdate(cb(`sk:${a + 1}`, 102), ENV(db), d); // 102 是最新，可略過
    expect(d.sent.length).toBe(before + 1);
    await handleUpdate(cb(`sk:${a + 1}`, 102), ENV(db), d);
    expect(d.sent.length).toBe(before + 1);
    expect(second).toBeTruthy();
  });
  it("/read 展開的卡略過：不改資料，回到該級清單", async () => {
    const { db, d } = setup();
    const a = add(db, { imp: "高" });
    await handleUpdate(cb(`rv:${a}`), ENV(db), d);
    expect(row(db, a).last_pushed_at).toBeNull(); expect(row(db, a).push_message_id).toBeNull();
    const kb = d.sent[0].extra.reply_markup.inline_keyboard;
    expect(kb[0][1].callback_data).toBe("sb:高");
    const snapshot = JSON.stringify(db.raw.prepare("SELECT * FROM items").all());
    await handleUpdate(cb("sb:高"), ENV(db), d);
    expect(d.sent.at(-1).text).toContain("高");
    expect(JSON.stringify(db.raw.prepare("SELECT * FROM items").all())).toBe(snapshot);
  });
});

describe("/read", () => {
  it("全部為 0", async () => {
    const { db, d } = setup();
    add(db, { status: "待確認" });
    await handleUpdate(msg("/read"), ENV(db), d);
    expect(d.sent[0].text).toBe("目前沒有待閱讀的收藏。");
  });
  it("三顆計數按鈕；清單最多 5 筆且收藏最早在前；點標題送導讀卡", async () => {
    const { db, d } = setup();
    const ids = []; for (let i = 0; i < 7; i++) ids.push(add(db, { imp: "高", title: `H${i}`, at: `2026-01-0${7 - i}T00:00:00Z` }));
    add(db, { imp: "低" }); add(db, { imp: "中", status: "閱讀完畢" });
    await handleUpdate(msg("/read"), ENV(db), d);
    expect(d.sent[0].extra.reply_markup.inline_keyboard[0].map((b) => b.text)).toEqual(["高 (7)", "中 (0)", "低 (1)"]);
    await handleUpdate(cb("rl:高"), ENV(db), d);
    const list = d.sent[1];
    expect(list.extra.reply_markup.inline_keyboard).toHaveLength(5);
    expect(list.text).toContain("還有 2 筆");
    expect(list.text.indexOf("H6")).toBeLessThan(list.text.indexOf("H5")); // 最早（i=6 日期最早）在前
    await handleUpdate(cb(list.extra.reply_markup.inline_keyboard[0][0].callback_data), ENV(db), d);
    expect(d.sent[2].text).toContain("📖 H6");
    expect(d.sent[2].extra.reply_markup.inline_keyboard[0].map((b) => b.callback_data)).toEqual([`rd:${ids[6]}`, "sb:高"]);
  });
});

describe("彙整", () => {
  it("含閱讀完畢（✅）與待閱讀筆數", async () => {
    const db = makeDb();
    add(db, { title: "讀完的", status: "閱讀完畢", at: new Date().toISOString() });
    add(db, { title: "沒讀的", at: new Date().toISOString() });
    const t = await buildDigest(db);
    expect(t).toContain("✅ 【中】讀完的");
    expect(t).toContain("沒讀的");
    expect(t).toContain("待閱讀 1 則");
  });
});

describe("Notion 狀態同步", () => {
  const page = (id, st) => ({ id, properties: { 狀態: { select: { name: st } } } });
  const stubNotion = (pages) => {
    const calls = [];
    vi.stubGlobal("fetch", vi.fn(async (_u, init) => {
      const b = JSON.parse(init.body); calls.push(b);
      const i = b.start_cursor ? Number(b.start_cursor) : 0;
      const chunk = pages[i];
      return { ok: true, status: 200, json: async () => ({ results: chunk, has_more: i + 1 < pages.length, next_cursor: String(i + 1) }) };
    }));
    return calls;
  };
  const NE = (db) => ({ ...ENV(db), NOTION_TOKEN: "ntn_x", NOTION_DATA_SOURCE_ID: "ds" });
  it("雙向同步＋分頁；Notion 查不到的不改狀態", async () => {
    const db = makeDb();
    const read = add(db, { page: "aaaa-1" }), unread = add(db, { page: "bbbb-2", status: "閱讀完畢" }), gone = add(db, { page: "cccc-3" }), same = add(db, { page: "dddd-4" });
    const calls = stubNotion([[page("aaaa1", "閱讀完畢")], [page("bbbb-2", "已歸檔"), page("dddd4", "已歸檔")]]);
    const r = await syncFromNotion(NE(db), db);
    expect(calls).toHaveLength(2); // 分頁讀完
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
  it("狀態 undefined／非 select／空值：略過該頁，不改", async () => {
    const db = makeDb();
    const a = add(db, { page: "aaaa-1" }), b = add(db, { page: "bbbb-2" }), c = add(db, { page: "cccc-3" }), e = add(db, { page: "dddd-4" });
    stubNotion([[{ id: "aaaa1", properties: {} }, { id: "bbbb2", properties: { 狀態: { select: null } } }, { id: "cccc3", properties: { 狀態: { select: { name: "其他" } } } }, page("dddd4", "閱讀完畢")]]);
    const r = await syncFromNotion(NE(db), db);
    expect(r.aborted).toBe("low_match"); // 4 筆只對上 1 筆，整批放棄
    for (const id of [a, b, c, e]) expect(row(db, id).status).toBe("已歸檔");
  });
  it("status 型別的屬性也能讀", async () => {
    const db = makeDb(); const a = add(db, { page: "aaaa-1" });
    stubNotion([[{ id: "aaaa1", properties: { 狀態: { status: { name: "閱讀完畢" } } } }]]);
    await syncFromNotion(NE(db), db);
    expect(row(db, a).status).toBe("閱讀完畢");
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
    expect(d.sent[0].extra.reply_markup.inline_keyboard[0][0].text).toBe("高 (1)");
    await runScheduled({ cron: "0 0 * * *" }, ENV(db), d);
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
    await runScheduled({ cron: "0 1 * * SUN" }, ENV(db), d);
    await runScheduled({ cron: "0 0 * * *" }, ENV(db), d);
    expect(d.sync).toHaveBeenCalledTimes(3);
  });
});
