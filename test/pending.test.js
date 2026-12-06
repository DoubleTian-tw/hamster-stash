import { describe, it, expect, vi } from "vitest";
import { handleUpdate } from "../src/handler.js";
import { makeDb, makeDeps, ENV, msg, R } from "./helpers.js";
import { GeminiError } from "../src/gemini.js";

const cb = (data, mid = 900) => ({ callback_query: { id: "c", from: { id: 42 }, data, message: { message_id: mid, chat: { id: 42 } } } });
const rows = (db) => db.raw.prepare("SELECT * FROM items ORDER BY id").all();
const send = (db, d, u) => handleUpdate(u, ENV(db), d);
const U = "https://www.threads.com/share/abc?igsh=1";

describe("/pending 按鈕", () => {
  it("每項一顆按鈕（≤64 bytes），點下去重送確認卡、不呼叫 Gemini、舊卡失效", async () => {
    const db = makeDb(), sum = vi.fn(async () => R({ title: "很長很長很長很長很長很長很長很長標題", is_truncated: true }));
    const d = makeDeps({ summarize: sum });
    d.tg.editText = vi.fn(async () => ({}));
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
    const kb = card.extra.reply_markup.inline_keyboard.flat().map((b) => b.text);
    expect(kb).toEqual(expect.arrayContaining(["AI 新聞", "其他標籤…", "重要度 高", "🗑 不收藏"]));
    expect(d.tg.editText).toHaveBeenCalledWith(42, oldMid, expect.stringContaining("已移到下方"));
    expect(rows(db)[0].bot_message_id).not.toBe(oldMid);
    // 舊卡按鈕失效
    const answer = vi.fn(async () => ({})); d.tg.answerCallback = answer;
    const archive = vi.fn(); d.archive = archive;
    await send(db, d, cb("p:1:高", oldMid));
    expect(answer.mock.calls.at(-1)[1]).toContain("已更新");
    expect(archive).not.toHaveBeenCalled();
  });
  it("在新卡選完標籤與重要度即歸檔", async () => {
    const db = makeDb(), d = makeDeps();
    await send(db, d, msg(U));
    await send(db, d, cb("pc:1"));
    const mid = rows(db)[0].bot_message_id;
    await send(db, d, cb("t:1:0", mid)); await send(db, d, cb("p:1:中", mid));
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
    expect(p.text).toContain("（未摘要）");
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
    expect(d.sent.at(-1).text).toContain("免費額度");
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
