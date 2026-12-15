import { describe, it, expect, vi } from "vitest";
import { handleUpdate, notionUrlOf } from "../src/handler.js";
import { createTelegram } from "../src/telegram.js";
import { sendDigest } from "../src/digest.js";
import { COPY } from "../src/copy.js";
import { makeDb, makeDeps, ENV, msg, R, spyEdit } from "./helpers.js";
import { GeminiError } from "../src/gemini.js";

const cb = (data, mid = 101) => ({ callback_query: { id: "c", from: { id: 42 }, data, message: { message_id: mid, chat: { id: 42 } } } });
const rows = (db) => db.raw.prepare("SELECT * FROM items ORDER BY id").all();
const send = (db, d, u) => handleUpdate(u, ENV(db), d);
const URL1 = "https://www.threads.com/share/abc?igsh=XYZ&utm_source=q";

async function archived(db, d) {
  await send(db, d, msg(URL1));
  const mid = rows(db)[0].bot_message_id;
  await send(db, d, cb("ok:1", mid));
}

describe("不收藏", () => {
  it("確認訊息有「不收藏」按鈕；先確認再取消；不寫 Notion；原訊息改成已取消", async () => {
    const db = makeDb(), archive = vi.fn(), edit = vi.fn(async () => ({})), d = makeDeps({ archive });
    spyEdit(d, edit);
    await send(db, d, msg(URL1));
    const kb = d.sent[0].extra.reply_markup.inline_keyboard.flat();
    expect(kb.some((b) => b.text.includes("不收藏") && b.callback_data === "rm:1")).toBe(true);
    const botMid = rows(db)[0].bot_message_id;
    await send(db, d, cb("rm:1", botMid));
    const q = d.sent.at(-1);
    expect(q.text).toContain("確定不收藏這則？");
    expect(q.extra.reply_markup.inline_keyboard[0].map((b) => b.text)).toEqual(["確定", "返回"]);
    expect(rows(db)[0].status).toBe("待確認"); // 尚未確認
    await send(db, d, cb("rmy:1", 555));
    expect(rows(db)[0].status).toBe("已取消");
    expect(archive).not.toHaveBeenCalled();
    expect(edit).toHaveBeenCalledWith(42, botMid, COPY.persona.cancelled);
  });
  it("返回不改狀態", async () => {
    const db = makeDb(), d = makeDeps();
    await send(db, d, msg(URL1));
    await send(db, d, cb("rmn:1", 555));
    expect(rows(db)[0].status).toBe("待確認");
  });
  it("「未摘要」回覆也有不收藏按鈕，可取消", async () => {
    const db = makeDb(), d = makeDeps({ summarize: async () => { throw new GeminiError("http", 503); } });
    await send(db, d, msg(URL1));
    expect(d.sent[0].extra.reply_markup.inline_keyboard[0][0].callback_data).toBe("rm:1");
    await send(db, d, cb("rmy:1", 9));
    expect(rows(db)[0].status).toBe("已取消");
  });
  it("/remove 列出待確認＋未摘要（含連結、按鈕），確認後移除；無項目時提示", async () => {
    const db = makeDb(), d = makeDeps();
    await send(db, d, msg("/remove"));
    expect(d.sent[0].text).toBe(COPY.persona.pendingEmpty);
    await send(db, d, msg(URL1));
    await send(db, d, msg("/remove"));
    const m = d.sent.at(-1);
    expect(m.text).toContain(URL1); // 原始連結（含追蹤參數）
    expect(m.extra.reply_markup.inline_keyboard[0][0].callback_data).toBe("rm:1:l"); // :l ＝ 從 /remove 清單來
    await send(db, d, cb("rm:1:l", 700)); await send(db, d, cb("rmy:1:l", 701));
    expect(rows(db)[0].status).toBe("已取消");
    await send(db, d, msg("/pending"));
    expect(d.sent.at(-1).text).toBe(COPY.persona.pendingEmpty); // /pending 不顯示已取消
  });
  it("已歸檔的舊移除按鈕提供該項目的放生動作", async () => {
    const db = makeDb(), d = makeDeps();
    await archived(db, d);
    await send(db, d, cb("rm:1", 800));
    const m = d.sent.at(-1);
    expect(m.text).toContain("請不要在 Notion 刪除");
    expect(m.extra.reply_markup.inline_keyboard.flat()).toEqual([{ text: "🫳 放生", callback_data: "rr:1:r" }]);
    expect(rows(db)[0].status).toBe("已歸檔");
    await send(db, d, cb("rmy:1", 801));
    expect(rows(db)[0].status).toBe("已歸檔");
    await send(db, d, cb(m.extra.reply_markup.inline_keyboard[0][0].callback_data, m.message_id));
    expect(rows(db)[0].status).toBe("已放生");
  });
  it("已取消不擋重複連結：可重新收藏（重用原紀錄）；舊按鈕安全", async () => {
    const db = makeDb(), d = makeDeps();
    await send(db, d, msg(URL1));
    await send(db, d, cb("rmy:1", 9));
    const answer = vi.fn(async () => ({})); d.tg.answerCallback = answer;
    await send(db, d, cb("p:1:高", 101));
    expect(answer.mock.calls.at(-1)[1]).toContain("已取消");
    await send(db, d, cb("rm:1", 101));
    expect(answer.mock.calls.at(-1)[1]).toContain("已經取消");
    await send(db, d, msg("https://threads.com/share/abc"));
    expect(rows(db)).toHaveLength(1);
    expect(rows(db)[0]).toMatchObject({ status: "待確認", original_url: "https://threads.com/share/abc" });
    expect(d.sent.at(-1).text).toContain("🔗 https://threads.com/share/abc");
  });
});

describe("連結與 Notion 連結", () => {
  it("確認訊息最上面一行是原始連結（保留追蹤參數），純文字顯示無連結", async () => {
    const db = makeDb(), d = makeDeps();
    await send(db, d, msg(URL1));
    expect(d.sent[0].text.split("\n")[0]).toMatch(/^（[^）]{2,6}）/); // 人設開場在最上面
    expect(d.sent[0].text.split("\n")[2]).toBe(`🔗 ${URL1}`); // 接著是原始連結
    expect(rows(db)[0].url_norm).toBe("https://threads.com/share/abc");
    await send(db, d, msg("/save 純文字")); await send(db, d, cb("sn:1", 5));
    expect(d.sent.at(-1).text).not.toContain("🔗");
    await send(db, d, msg("/pending"));
    expect(d.sent.at(-1).text).toContain("［無連結］");
  });
  it("歸檔完成：兩顆 url 按鈕，Notion 網址存入 D1", async () => {
    const db = makeDb(), d = makeDeps();
    await archived(db, d);
    const m = d.sent.at(-1);
    expect(m.extra.reply_markup.inline_keyboard[0]).toEqual([{ text: "在 Notion 開啟", url: "https://www.notion.so/page-abc" }, { text: "原始貼文", url: URL1 }]);
    expect(rows(db)[0].notion_url).toBe("https://www.notion.so/page-abc");
  });
  it("API 沒回 url 時用頁面 id 組出網址", async () => {
    const db = makeDb(), d = makeDeps({ archive: async () => ({ id: "aaaa-bbbb-cccc", url: null }) });
    await archived(db, d);
    expect(rows(db)[0].notion_url).toBe("https://www.notion.so/aaaabbbbcccc");
    expect(notionUrlOf({ notion_page_id: "x-y" })).toBe("https://www.notion.so/xy");
  });
  it("補內容選單說明文字帶連結", async () => {
    const db = makeDb(), d = makeDeps({ summarize: async () => R({ needsScreenshot: true }) });
    await send(db, d, msg(URL1));
    await send(db, d, msg("/save 內容"));
    expect(d.sent.at(-1).text).toContain(URL1);
  });
  it("舊資料沒有 original_url 時退用 url", async () => {
    const db = makeDb(), d = makeDeps();
    db.raw.prepare("INSERT INTO items (chat_id,message_id,src_key,url,title,status,created_at) VALUES (42,1,'k','https://old.example/a','舊','待確認','2026-01-01T00:00:00Z')").run();
    await send(db, d, msg("/pending"));
    expect(d.sent.at(-1).text).toContain("https://old.example/a");
  });
});

describe("Telegram 呼叫", () => {
  it("所有 sendMessage 關閉連結預覽", async () => {
    const f = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, result: {} }) });
    vi.stubGlobal("fetch", f);
    await createTelegram({ TELEGRAM_BOT_TOKEN: "t" }).sendMessage(1, "x");
    expect(JSON.parse(f.mock.calls[0][1].body).link_preview_options).toEqual({ is_disabled: true });
    vi.unstubAllGlobals();
  });
  it("setMyCommands 送出七個指令（default scope）", async () => {
    const f = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, result: true }) });
    vi.stubGlobal("fetch", f);
    await createTelegram({ TELEGRAM_BOT_TOKEN: "t" }).setMyCommands();
    const b = JSON.parse(f.mock.calls[0][1].body);
    expect(b.commands.map((c) => c.command)).toEqual(["pending", "save", "remove", "read", "learn", "weekly", "help"]);
    expect(b.scope).toEqual({ type: "default" });
    vi.unstubAllGlobals();
  });
});

describe("導覽", () => {
  it("/start：三步驟＋看全部指令按鈕，並呼叫 setMyCommands；失敗不影響", async () => {
    const db = makeDb(), set = vi.fn(async () => { throw new Error("tg 500"); }), d = makeDeps();
    d.tg.setMyCommands = set;
    await send(db, d, msg("/start"));
    expect(set).toHaveBeenCalled();
    const m = d.sent[0];
    expect(m.text).toContain("/help");
    expect(m.extra.reply_markup.inline_keyboard[0][0]).toMatchObject({ text: "看全部指令", callback_data: "help" });
    expect(d.sent).toHaveLength(1);
    await send(db, d, cb("help", 3));
    expect(d.sent.at(-1).text).toContain("/remove");
  });
  it("/help 文案與純文字提示附指令列", async () => {
    const db = makeDb(), d = makeDeps();
    await send(db, d, msg("/help"));
    for (const k of ["/pending", "/save", "/remove", "/help", "分享"]) expect(d.sent[0].text).toContain(k);
    await send(db, d, msg("閒聊"));
    expect(d.sent.at(-1).text).toContain("指令：/pending /save /remove /read /learn /weekly /help");
  });
  it("每週彙整呼叫 setMyCommands，失敗不影響發送", async () => {
    const db = makeDb(), d = makeDeps();
    d.tg.setMyCommands = vi.fn(async () => { throw new Error("x"); });
    await expect(sendDigest({ ALLOWED_TELEGRAM_USER_ID: "42" }, d.tg, db)).resolves.toBeUndefined();
    expect(d.sent[0].text).toContain("指令：/pending /save /remove /read /learn /weekly /help");
    expect(d.tg.setMyCommands).toHaveBeenCalled();
  });
});
