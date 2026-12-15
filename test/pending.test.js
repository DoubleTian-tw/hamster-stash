import { describe, it, expect, vi } from "vitest";
import { handleUpdate } from "../src/handler.js";
import { makeDb, makeDeps, ENV, msg, R } from "./helpers.js";
import { GeminiError } from "../src/gemini.js";
import { DAILY_CRON, DEEP_CRONS, runScheduled } from "../src/scheduled.js";

const cb = (data, mid = 900) => ({ callback_query: { id: "c", from: { id: 42 }, data, message: { message_id: mid, chat: { id: 42 } } } });
const rows = (db) => db.raw.prepare("SELECT * FROM items ORDER BY id").all();
const send = (db, d, u) => handleUpdate(u, ENV(db), d);
const U = "https://www.threads.com/share/abc?igsh=1";

describe("/pending 按鈕", () => {
  it("每項一顆按鈕（≤64 bytes），點下去重送確認卡、不呼叫 Gemini、舊卡失效", async () => {
    const db = makeDb(), sum = vi.fn(async () => R({ title: "很長很長很長很長很長很長很長很長標題", is_truncated: true }));
    const d = makeDeps({ summarize: sum });
    d.tg.editText = vi.fn(d.tg.editText);
    await send(db, d, msg(U));
    const oldMid = rows(db)[0].bot_message_id;
    await send(db, d, msg("/pending"));
    const m = d.sent.at(-1);
    expect(m.text).toContain(U);
    const btn = m.extra.reply_markup.inline_keyboard[0][0];
    expect(btn.callback_data).toBe("pc:1");
    expect([...btn.text].length).toBeLessThanOrEqual(20);
    await send(db, d, cb("pc:1"));
    expect(sum).toHaveBeenCalledTimes(1); // 沒有再呼叫 Gemini
    const card = d.sent.at(-1);
    expect(card.text.split("\n").slice(0, 3).join("\n")).toContain("原文被截斷");
    expect(card.text).toContain(`🔗 ${U}`);
    expect(card.text).toContain("待確認超過 12 小時，早上 8 點會自動收進倉庫");
    const kb = card.extra.reply_markup.inline_keyboard.flat().map((b) => b.text);
    expect(kb).toEqual(expect.arrayContaining(["✅ AI 新聞", "其他標籤…", "重要度 高", "✅ 收下", "🗑 不收藏"]));
    expect(d.tg.editText).toHaveBeenCalledWith(42, oldMid, expect.stringContaining("已移到下方"));
    expect(rows(db)[0].bot_message_id).not.toBe(oldMid);
    // 舊卡按鈕失效
    const answer = vi.fn(async () => ({})); d.tg.answerCallback = answer;
    const archive = vi.fn(); d.archive = archive;
    await send(db, d, cb("p:1:高", oldMid));
    expect(answer.mock.calls.at(-1)[1]).toContain("已更新");
    expect(archive).not.toHaveBeenCalled();
  });
  it("在新卡按「收下」即歸檔", async () => {
    const db = makeDb(), d = makeDeps();
    await send(db, d, msg(U));
    await send(db, d, cb("pc:1"));
    const mid = rows(db)[0].bot_message_id;
    await send(db, d, cb("ok:1", mid));
    expect(rows(db)[0].status).toBe("已歸檔");
  });
  it("最多 5 筆＋還有 N 筆；未摘要標註且按鈕為重新摘要", async () => {
    const db = makeDb(), d = makeDeps({ summarize: async () => { throw new GeminiError("http", 503); } });
    await send(db, d, msg("https://a.com/0"));
    const d2 = makeDeps();
    for (let i = 1; i < 7; i++) await send(db, d2, msg(`https://a.com/${i}`));
    await send(db, d2, msg("/pending"));
    const m = d2.sent.at(-1);
    expect(m.text).toContain("還有 2 筆，處理後再查看");
    expect(m.text.length).toBeLessThanOrEqual(4096);
    const db2 = makeDb();
    await send(db2, d, msg("https://a.com/x"));
    await send(db2, d, msg("/pending"));
    const p = d.sent.at(-1);
    expect(p.text).toContain("［未摘要］");
    expect(p.extra.reply_markup.inline_keyboard[0][0]).toMatchObject({ callback_data: "rs:1" });
    expect(p.extra.reply_markup.inline_keyboard[0][0].text).toContain("重新摘要");
  });
  it("未摘要重新摘要成功：送確認卡並改為待確認；失敗：白話原因、維持未摘要、只呼叫一次", async () => {
    const db = makeDb(), fail = vi.fn(async () => { throw new GeminiError("http", 429); }), d = makeDeps({ summarize: fail });
    await send(db, d, msg("https://a.com/x"));
    expect(rows(db)[0].status).toBe("未摘要");
    await send(db, d, cb("rs:1"));
    expect(fail).toHaveBeenCalledTimes(2); // 1 次為原收藏、1 次為重新摘要（不連續重試）
    expect(rows(db)[0].status).toBe("未摘要");
    expect(d.sent.at(-1).text).toContain("額度");
    const ok = makeDeps();
    await send(db, ok, cb("rs:1"));
    expect(rows(db)[0]).toMatchObject({ status: "待確認", title: "主題：結論" });
    expect(ok.sent.at(-1).extra.reply_markup.inline_keyboard.flat().some((b) => b.text.includes("不收藏"))).toBe(true);
  });
  it("已歸檔／已取消項目的按鈕只提示狀態", async () => {
    const db = makeDb(), d = makeDeps();
    await send(db, d, msg(U));
    const answer = vi.fn(async () => ({})); d.tg.answerCallback = answer;
    db.raw.prepare("UPDATE items SET status='已歸檔'").run();
    await send(db, d, cb("pc:1")); await send(db, d, cb("rs:1"));
    expect(answer.mock.calls.map((c) => c[1])).toEqual(["這筆已經歸檔了", "這筆已經歸檔了"]);
    db.raw.prepare("UPDATE items SET status='已取消'").run();
    await send(db, d, cb("pc:1"));
    expect(answer.mock.calls.at(-1)[1]).toContain("已取消");
    await send(db, d, cb("pc:999"));
    expect(answer.mock.calls.at(-1)[1]).toContain("找不到");
  });
  it("非白名單按鈕忽略；/help 說明可點選", async () => {
    const db = makeDb(), d = makeDeps();
    await handleUpdate({ callback_query: { id: "c", from: { id: 7 }, data: "pc:1", message: { message_id: 1, chat: { id: 7 } } } }, ENV(db), d);
    expect(d.sent).toHaveLength(0);
    await send(db, d, msg("/help"));
    expect(d.sent[0].text).toContain("直接點選收藏");
  });
});

describe("每日自動歸檔", () => {
  const daily = { cron: DAILY_CRON, scheduledTime: Date.parse("2026-06-02T00:00:00Z") };
  const old = "2026-06-01T11:59:59.999Z";
  const setCreated = (db, id, at = old) => db.raw.prepare("UPDATE items SET created_at=? WHERE id=?").run(at, id);
  const run = (db, d) => runScheduled(daily, ENV(db), d);

  it("每天 08:00 只歸檔超過 12 小時且選好欄位的待確認項目，當天即可進每日推播", async () => {
    const db = makeDb();
    const summarize = vi.fn(async () => R({ title: "免費課程清單", content_type: "資源清單" }));
    const archive = vi.fn(async () => ({ id: "page-id", url: "https://www.notion.so/page-id" }));
    const d = makeDeps({ summarize, archive });
    d.tg.editReplyMarkup = vi.fn(d.tg.editReplyMarkup);

    for (let i = 1; i <= 7; i++) await send(db, d, msg(`https://example.com/${i}`));
    const firstCard = rows(db)[0].bot_message_id;
    await send(db, d, cb("t:1:3", firstCard));
    await send(db, d, cb("p:1:低", firstCard));
    await send(db, d, cb("rm:6", rows(db)[5].bot_message_id));
    await send(db, d, cb("rmy:6", d.sent.at(-1).message_id));
    for (const id of [1, 4, 5, 6, 7]) setCreated(db, id);
    setCreated(db, 2, "2026-06-01T12:00:00.000Z");
    setCreated(db, 3, "2026-06-01T12:00:00.001Z");
    db.raw.prepare("UPDATE items SET selected_tag=NULL WHERE id=4").run();
    db.raw.prepare("UPDATE items SET status='未摘要' WHERE id=5").run();
    db.raw.prepare("UPDATE items SET bot_message_id=NULL, depth=NULL WHERE id=7").run();
    db.raw.prepare("UPDATE items SET archive_started_at=? WHERE id=7").run(old); // 先前的 Worker 已中斷，可重新取得歸檔權

    await runScheduled({ cron: DEEP_CRONS[0], scheduledTime: daily.scheduledTime }, ENV(db), d);
    expect(archive).not.toHaveBeenCalled();
    await run(db, d);

    expect(summarize).toHaveBeenCalledTimes(7);
    expect(archive.mock.calls.map(([, item]) => item.id)).toEqual([1, 7]);
    expect(archive.mock.calls[0][1]).toMatchObject({ selected_tag: "課程學習", importance: "低", depth: "短讀", est_minutes: 3 });
    expect(rows(db).map((item) => item.status)).toEqual(["已歸檔", "待確認", "待確認", "待確認", "未摘要", "已取消", "已歸檔"]);
    expect(rows(db)[0]).toMatchObject({ notion_page_id: "page-id", bot_message_id: null, archive_started_at: null });
    expect(rows(db)[6]).toMatchObject({ depth: "短讀", est_minutes: 3, depth_rubric: 3 });
    expect(d.tg.editReplyMarkup).toHaveBeenCalledWith(42, firstCard, { inline_keyboard: [] });
    expect(d.sent.at(-1).extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data)).toEqual(expect.arrayContaining(["sk:1", "sk:7"]));
    expect(db.raw.prepare("SELECT item_id, source FROM events WHERE type='archived' ORDER BY id").all()).toEqual([
      { item_id: 1, source: "daily" }, { item_id: 7, source: "daily" },
    ]);
  });

  it("Notion 失敗保留待確認和原卡，後續項目照常歸檔，原卡可手動重試", async () => {
    const db = makeDb();
    const archive = vi.fn().mockRejectedValueOnce(new Error("notion unavailable")).mockResolvedValue("page-id");
    const d = makeDeps({ archive });
    await send(db, d, msg(U));
    await send(db, d, msg("https://example.com/next"));
    const mid = rows(db)[0].bot_message_id;
    setCreated(db, 1);
    setCreated(db, 2);

    await run(db, d);
    expect(rows(db)[0]).toMatchObject({ status: "待確認", bot_message_id: mid, notion_page_id: null, archive_started_at: null });
    expect(rows(db)[1].status).toBe("已歸檔");
    expect(d.sent.some((m) => m.text.includes("寫入 Notion 失敗"))).toBe(true);
    await send(db, d, cb("ok:1", mid));
    expect(rows(db)[0].status).toBe("已歸檔");
    expect(archive.mock.calls.map(([, item]) => item.id)).toEqual([1, 2, 1]);
  });

  it("排程開始寫入後，手動收下不會重複寫入，取消也不會覆蓋歸檔結果", async () => {
    const db = makeDb();
    let started, finish;
    const entered = new Promise((resolve) => { started = resolve; });
    const pending = new Promise((resolve) => { finish = resolve; });
    const archive = vi.fn(async () => { started(); return pending; });
    const d = makeDeps({ archive });
    await send(db, d, msg(U));
    const mid = rows(db)[0].bot_message_id;
    setCreated(db, 1);

    const scheduled = run(db, d);
    await entered;
    await send(db, d, cb("ok:1", mid));
    await send(db, d, cb("rmy:1"));
    expect(rows(db)[0].status).toBe("待確認");
    finish("page-id");
    await scheduled;
    expect(archive).toHaveBeenCalledTimes(1);
    expect(rows(db)[0].status).toBe("已歸檔");
  });

  it("已歸檔項目不會被晚到的補充摘要改回待確認", async () => {
    const db = makeDb();
    let started, finish;
    const entered = new Promise((resolve) => { started = resolve; });
    const pending = new Promise((resolve) => { finish = resolve; });
    const summarize = vi.fn().mockResolvedValueOnce(R()).mockImplementationOnce(async () => { started(); return pending; });
    const d = makeDeps({ summarize });
    await send(db, d, msg(U));
    const item = rows(db)[0];
    setCreated(db, 1);

    const supplement = send(db, d, msg("補充內容", { reply_to_message: { message_id: item.bot_message_id } }));
    await entered;
    await run(db, d);
    finish(R({ title: "較晚完成的摘要" }));
    await supplement;
    expect(rows(db)[0]).toMatchObject({ status: "已歸檔", title: item.title, raw_text: item.raw_text });
  });

  it("排程未注入測試用歸檔函式時，使用既有的 Notion 建頁流程", async () => {
    const db = makeDb();
    const d = makeDeps();
    delete d.archive;
    await send(db, d, msg(U));
    setCreated(db, 1);
    const request = vi.fn(async (_url, options) => {
      return options.method === "GET"
        ? Response.json({ properties: {} })
        : Response.json({ id: "notion-page", url: "https://www.notion.so/notion-page" });
    });
    vi.stubGlobal("fetch", request);
    try {
      await run(db, d);
    } finally {
      vi.unstubAllGlobals();
    }
    const [, options] = request.mock.calls.find(([, init]) => init.method === "POST");
    expect(JSON.parse(options.body).properties).toMatchObject({
      標籤: { select: { name: "AI 新聞" } },
      重要度: { select: { name: "中" } },
      狀態: { select: { name: "已歸檔" } },
    });
    expect(rows(db)[0]).toMatchObject({ status: "已歸檔", notion_page_id: "notion-page" });
  });
});
