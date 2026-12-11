import { describe, it, expect } from "vitest";
import { handleUpdate } from "../src/handler.js";
import { COPY } from "../src/copy.js";
import { GeminiError } from "../src/gemini.js";
import { makeDb, makeDeps, ENV, msg, R, spyEdit } from "./helpers.js";

const cb = (data, mid) => ({ callback_query: { id: "c", from: { id: 42 }, data, message: { message_id: mid, chat: { id: 42 } } } });
const rows = (db) => db.raw.prepare("SELECT * FROM items ORDER BY id").all();
const send = (db, d, u) => handleUpdate(u, ENV(db), d);
const isPlaceholder = (t) => COPY.persona.processing.includes(t);
const A = "https://example.com/a", B = "https://example.com/b", C = "https://example.com/c";

describe("收到連結先回「處理中」", () => {
  it("抓網頁與摘要之前就先送出佔位＋輸入中；處理完同一則被 edit 成確認卡，聊天室只剩一則", async () => {
    const db = makeDb();
    const d = makeDeps();
    const seen = {};
    d.fetchPage = async () => { seen.atFetch = d.calls.map((c) => c.op); return { ok: true, title: "t", description: "內文" }; };
    d.summarize = async () => { seen.atSummarize = d.calls.map((c) => c.op); return R(); };
    await send(db, d, msg(A));
    // 呼叫順序：先 typing、再送佔位，之後才抓網頁、呼叫 Gemini；最後才 edit
    expect(seen.atFetch).toEqual(["action", "send"]);
    expect(seen.atSummarize).toEqual(["action", "send"]);
    expect(d.calls.map((c) => c.op)).toEqual(["action", "send", "edit"]);
    expect(d.calls[0].action).toBe("typing");
    const ph = d.calls[1];
    expect(isPlaceholder(ph.text)).toBe(true);
    const edit = d.calls[2];
    expect(edit.message_id).toBe(ph.message_id);
    expect(edit.text).toContain("📌");
    expect(edit.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === "ok:1")).toBe(true);
    // 聊天室現況：只有那張確認卡，沒有殘留的「處理中」
    expect(d.sent).toHaveLength(1);
    expect(d.sent[0].text).toContain("📌");
    expect(d.sent.some((m) => isPlaceholder(m.text))).toBe(false);
    // 記錄的 message_id 是佔位訊息的 id，後續按鈕照常運作
    expect(rows(db)[0].bot_message_id).toBe(ph.message_id);
    await send(db, d, cb("p:1:高", ph.message_id));
    expect(rows(db)[0].importance).toBe("高");
    await send(db, d, cb("ok:1", ph.message_id));
    expect(rows(db)[0].status).toBe("已歸檔");
  });

  it("重複收藏：只回「已收藏過」，不發佔位、不打 typing", async () => {
    const db = makeDb();
    const d = makeDeps();
    await send(db, d, msg(A));
    d.calls.length = 0;
    await send(db, d, msg(A));
    expect(d.calls.map((c) => c.op)).toEqual(["send"]);
    expect(d.calls[0].text).toContain("這則已經收藏過了");
    expect(d.calls.some((c) => c.op === "action" || isPlaceholder(c.text))).toBe(false);
  });

  it("Gemini 失敗：佔位被換成錯誤文案（附不收藏按鈕），狀態未摘要、不殘留處理中", async () => {
    const db = makeDb();
    const d = makeDeps({ summarize: async () => { throw new GeminiError("http", 503); } });
    await send(db, d, msg(A));
    expect(d.calls.map((c) => c.op)).toEqual(["action", "send", "edit"]);
    const [, ph, edit] = d.calls;
    expect(edit.message_id).toBe(ph.message_id);
    expect(edit.text.startsWith(COPY.persona.glitch)).toBe(true);
    expect(edit.reply_markup.inline_keyboard[0][0].callback_data).toBe("rm:1");
    expect(d.sent).toHaveLength(1);
    expect(rows(db)[0]).toMatchObject({ status: "未摘要", bot_message_id: ph.message_id });
  });

  it("抓不到網頁（又沒有貼文字）：佔位換成翻不開的提示", async () => {
    const db = makeDb();
    const d = makeDeps({ fetchPage: async () => ({ ok: false, reason: "HTTP 404" }) });
    await send(db, d, msg(A));
    expect(d.sent).toHaveLength(1);
    expect(d.sent[0].text.startsWith(COPY.persona.fetchFail)).toBe(true);
    expect(rows(db)[0].status).toBe("未摘要");
  });

  it("一次多個連結：每則各自一則佔位（先全部回齊），各自換成自己的確認卡", async () => {
    const db = makeDb();
    const d = makeDeps();
    let atFirstFetch;
    d.fetchPage = async (u) => { atFirstFetch ??= d.sent.filter((m) => isPlaceholder(m.text)).length; return { ok: true, title: u, description: `內文 ${u}` }; };
    await send(db, d, msg(`${A} ${B} ${C}`));
    expect(atFirstFetch).toBe(3);
    const phs = d.calls.filter((c) => c.op === "send").map((c) => c.message_id);
    expect(phs).toHaveLength(3);
    expect(d.calls.filter((c) => c.op === "edit").map((c) => c.message_id)).toEqual(phs);
    expect(d.sent).toHaveLength(3);
    expect(d.sent.every((m) => m.text.includes("📌"))).toBe(true);
    expect(rows(db).map((r) => r.bot_message_id)).toEqual(phs);
  });

  it("多連結裡有重複的：重複那則只回已收藏過，其餘照常各一則佔位", async () => {
    const db = makeDb();
    const d = makeDeps();
    await send(db, d, msg(A));
    d.calls.length = 0;
    await send(db, d, msg(`${A} ${B}`));
    const sends = d.calls.filter((c) => c.op === "send");
    expect(sends.map((c) => isPlaceholder(c.text))).toEqual([false, true]);
    expect(sends[0].text).toContain("已經收藏過");
    expect(d.calls.filter((c) => c.op === "edit")).toHaveLength(1);
  });

  it("多連結其中一則出意外：它的佔位換成錯誤文案，後面的連結照常處理", async () => {
    const db = makeDb();
    const d = makeDeps();
    d.fetchPage = async (u) => { if (u === A) throw new Error("boom"); return { ok: true, title: "t", description: "內文" }; };
    await send(db, d, msg(`${A} ${B}`));
    expect(d.sent).toHaveLength(3); // 第一則的錯誤文案、第二則確認卡、外層的 glitch 通知
    expect(d.sent.some((m) => isPlaceholder(m.text))).toBe(false);
    expect(d.sent[1].text).toContain("📌");
  });

  it("edit 失敗：退回發新訊息並刪掉佔位；記錄的 message_id 是新訊息", async () => {
    const db = makeDb();
    const d = makeDeps();
    spyEdit(d, async () => { throw new Error("telegram editMessageText 400"); });
    await send(db, d, msg(A));
    expect(d.calls.map((c) => c.op)).toEqual(["action", "send", "edit", "send", "delete"]);
    const [, ph, , card, del] = d.calls;
    expect(del.message_id).toBe(ph.message_id);
    expect(card.text).toContain("📌");
    expect(d.sent).toHaveLength(1);
    expect(d.sent[0].message_id).toBe(card.message_id);
    expect(rows(db)[0].bot_message_id).toBe(card.message_id);
    await send(db, d, cb("ok:1", card.message_id));
    expect(rows(db)[0].status).toBe("已歸檔");
  });

  it("佔位送不出去：照舊發新訊息，收藏不受影響", async () => {
    const db = makeDb();
    const d = makeDeps();
    const base = d.tg.sendMessage;
    let first = true;
    d.tg.sendMessage = async (...a) => { if (first) { first = false; throw new Error("telegram sendMessage 500"); } return base(...a); };
    await send(db, d, msg(A));
    expect(d.sent).toHaveLength(1);
    expect(d.sent[0].text).toContain("📌");
    expect(rows(db)[0]).toMatchObject({ status: "待確認", bot_message_id: d.sent[0].message_id });
  });

  it("/save 純文字：存成新收藏時也先回佔位，再換成確認卡", async () => {
    const db = makeDb();
    const d = makeDeps();
    await send(db, d, msg("/save 一段很長的原文"));
    const menu = d.sent.at(-1).message_id;
    d.calls.length = 0;
    await send(db, d, cb("sn:1", menu));
    expect(d.calls.map((c) => c.op)).toEqual(["action", "send", "edit"]);
    expect(isPlaceholder(d.calls[1].text)).toBe(true);
    expect(d.sent.at(-1).text).toContain("📌");
  });

  it("補內容重算：先回佔位，成功時換成新確認卡、舊卡改成已移到下方", async () => {
    const db = makeDb();
    const d = makeDeps();
    await send(db, d, msg(A));
    const old = rows(db)[0].bot_message_id;
    d.calls.length = 0;
    await send(db, d, msg("補的原文", { reply_to_message: { message_id: old, from: { is_bot: true } } }));
    expect(d.calls.map((c) => c.op)).toEqual(["action", "send", "edit", "edit"]);
    const ph = d.calls[1].message_id;
    expect(d.calls[2].message_id).toBe(ph);
    expect(d.calls[3]).toMatchObject({ message_id: old, text: COPY.msg.moved });
    expect(rows(db)[0].bot_message_id).toBe(ph);
  });

  it("補內容時 Gemini 失敗：佔位換成錯誤文案，原收藏不變", async () => {
    const db = makeDb();
    const d = makeDeps();
    await send(db, d, msg(A));
    const old = rows(db)[0].bot_message_id;
    d.summarize = async () => { throw new GeminiError("http", 503); };
    d.calls.length = 0;
    await send(db, d, msg("補的原文", { reply_to_message: { message_id: old, from: { is_bot: true } } }));
    expect(d.calls.map((c) => c.op)).toEqual(["action", "send", "edit"]);
    expect(d.calls[2].text).toContain(COPY.msg.supplementKeep);
    expect(rows(db)[0].bot_message_id).toBe(old);
  });

  it("/pending 的「重新摘要」：先回佔位，成功換成確認卡", async () => {
    const db = makeDb();
    const d = makeDeps({ summarize: async () => { throw new GeminiError("http", 503); } });
    await send(db, d, msg(A));
    d.summarize = async () => R();
    d.calls.length = 0;
    await send(db, d, cb("rs:1", 999));
    expect(d.calls.map((c) => c.op)).toEqual(["action", "send", "edit", "edit"]);
    expect(isPlaceholder(d.calls[1].text)).toBe(true);
    expect(d.calls[2].text).toContain("📌");
    expect(rows(db)[0]).toMatchObject({ status: "待確認", bot_message_id: d.calls[1].message_id });
  });
});
