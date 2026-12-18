import { describe, it, expect, vi } from "vitest";
import { handleUpdate } from "../src/handler.js";
import worker from "../src/index.js";
import { makeDb, makeDeps, ENV, msg, AT } from "./helpers.js";

const add = (db, m, title, imp, status, tag = "其他", url = null) =>
  db.raw.prepare("INSERT INTO items (chat_id,message_id,src_key,url,original_url,title,selected_tag,importance,status,created_at,depth,depth_rubric) VALUES (42,?,?,?,?,?,?,?,?,?,'短讀',3)").run(m, "k" + m, url, url, title, tag, imp, status, new Date().toISOString());

describe("/weekly", () => {
  it("輸出與週日 cron 相同；無副作用（不 setMyCommands、不刪資料）", async () => {
    const db = makeDb();
    add(db, 1, "低的", "低", "已歸檔");
    add(db, 2, "高的", "高", "已歸檔", "AI 新聞", "https://x.y/a");
    add(db, 3, "待", null, "待確認");
    db.raw.prepare("INSERT INTO pending_inputs (chat_id,message_id,kind,content,created_at) VALUES (42,9,'text','x','2000-01-01T00:00:00Z')").run();
    const before = JSON.stringify(db.raw.prepare("SELECT * FROM items").all());

    const d = makeDeps(); d.tg.setMyCommands = vi.fn(async () => true);
    await handleUpdate(msg("/weekly"), ENV(db), d);
    const manual = d.sent[0].text;
    expect(manual).toContain("待確認：1 筆");
    expect(manual.indexOf("高的")).toBeLessThan(manual.indexOf("低的"));
    expect(manual).toContain("標籤：AI 新聞");
    expect(manual).toContain("https://x.y/a");
    expect(d.tg.setMyCommands).not.toHaveBeenCalled();
    expect(db.raw.prepare("SELECT COUNT(*) c FROM pending_inputs").get().c).toBe(1); // 沒清待指派
    expect(JSON.stringify(db.raw.prepare("SELECT * FROM items").all())).toBe(before);

    // cron 版
    const sent = [];
    vi.stubGlobal("fetch", vi.fn(async (_u, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }) }; }));
    let p; await worker.scheduled({ scheduledTime: AT.weekly }, { ...ENV(db), TELEGRAM_BOT_TOKEN: "t" }, { waitUntil: (x) => (p = x) });
    await p;
    vi.unstubAllGlobals();
    expect(sent.find((b) => b.text)?.text).toBe(manual);
    expect(sent.some((b) => b.commands)).toBe(true); // cron 才更新選單
    expect(db.raw.prepare("SELECT COUNT(*) c FROM pending_inputs").get().c).toBe(0); // cron 才清理
  });
  it("沒有項目：本週沒有新收藏＋待確認筆數", async () => {
    const db = makeDb(), d = makeDeps();
    add(db, 1, "待", null, "待確認");
    db.raw.prepare("UPDATE items SET created_at='2020-01-01T00:00:00Z'").run();
    await handleUpdate(msg("/weekly"), ENV(db), d);
    expect(d.sent[0].text).toContain("待確認：1 筆");
    expect(d.sent[0].text).toMatch(/^（[^）]{2,6}）/); // 沒有處理過 → 低能量週
    const e = makeDeps();
    await handleUpdate(msg("/weekly"), ENV(makeDb()), e);
    expect(e.sent[0].text).toMatch(/^（[^）]{2,6}）/);
  });
  it("非白名單忽略", async () => {
    const db = makeDb(), d = makeDeps();
    await handleUpdate({ message: { message_id: 1, from: { id: 7 }, chat: { id: 7 }, text: "/weekly" } }, ENV(db), d);
    expect(d.sent).toHaveLength(0);
  });
  it("/help 與 /start 提到 /weekly；指令選單七個", async () => {
    const db = makeDb(), d = makeDeps();
    await handleUpdate(msg("/help"), ENV(db), d); await handleUpdate(msg("/start"), ENV(db), d);
    expect(d.sent[0].text).toContain("/weekly");
    expect(d.sent[1].text).toContain("/help");
    const { COMMANDS } = await import("../src/commands.js");
    expect(COMMANDS).toHaveLength(7);
  });
});
