import { describe, it, expect } from "vitest";
import { handleUpdate } from "../src/handler.js";
import { runScheduled } from "../src/scheduled.js";
import { noCmd } from "../src/telegram.js";
import { normalize, dedupeRepeat, SYS } from "../src/gemini.js";
import { makeDb, makeDeps, ENV, msg, R, spyEdit, AT } from "./helpers.js";

// 半形斜線 + 英文字母，且前面不是英數字、冒號、斜線、點
const CMD = /(?<![A-Za-z0-9:/.])\/[A-Za-z]/;
const cb = (data, mid = 500) => ({ callback_query: { id: "c1", from: { id: 42 }, data, message: { message_id: mid, chat: { id: 42 } } } });

describe("noCmd：收藏內容的 /指令樣式改全形", () => {
  it("/boost → ／boost；句首 /ship；括號內", () => {
    expect(noCmd("試試 /boost 指令")).toBe("試試 ／boost 指令");
    expect(noCmd("/ship 一下")).toBe("／ship 一下");
    expect(noCmd("（/advisor）")).toBe("（／advisor）");
    expect(noCmd("換行\n/teamwork")).toBe("換行\n／teamwork");
  });
  it("同一則多個指令", () => {
    expect(noCmd("/boost、/teamwork 與 /ship /advisor")).toBe("／boost、／teamwork 與 ／ship ／advisor");
  });
  it("網址、and/or、1/2、路徑不動", () => {
    for (const s of ["https://github.com/foo/bar", "see https://x.com/boost?a=/b", "and/or", "1/2", "w/o", "TCP/IP", "a.com/path", "//cdn.x/y", "約 3/4 的人", "/123", "/ 空白", "/中文"]) expect(noCmd(s)).toBe(s);
    expect(noCmd("https://x.com/a 再用 /boost")).toBe("https://x.com/a 再用 ／boost");
  });
  it("空值安全", () => {
    expect(noCmd(null)).toBe("");
    expect(noCmd(undefined)).toBe("");
  });
});

describe("dedupeRepeat：標題與一句話連續重複詞", () => {
  it("免費免費 → 免費；慢慢、看看不動", () => {
    expect(dedupeRepeat("CS Learn：卡內基美倫推出免費免費電腦科學課程")).toBe("CS Learn：卡內基美倫推出免費電腦科學課程");
    expect(dedupeRepeat("慢慢來")).toBe("慢慢來");
    expect(dedupeRepeat("看看")).toBe("看看");
    expect(dedupeRepeat("電腦科學電腦科學入門")).toBe("電腦科學入門");
    expect(dedupeRepeat("不相鄰的免費與免費")).toBe("不相鄰的免費與免費");
  });
  it("normalize 清標題與一句話，重點不動；prompt 有禁止重複詞規則", () => {
    const r = normalize({ title: "推出免費免費課程", one_liner: "提供提供資源", key_points: ["免費免費"], tags: ["其他"] });
    expect(r.title).toBe("推出免費課程");
    expect(r.one_liner).toBe("提供資源");
    expect(r.key_points).toEqual(["免費免費"]);
    expect(SYS).toContain("不得出現連續重複的詞");
  });
});

const BAD = R({ title: "指令：/boost 與 /teamwork", one_liner: "輸入 /ship 就能 /advisor", key_points: ["先 /boost", "and/or 1/2 https://a.com/boost"], list_items: ["步驟 /ship"], cautions: ["勿用 /teamwork"] });
const allText = (d) => d.sent.map((s) => s.text).join("\n---\n");

function seed(db, o = {}) {
  db.raw.prepare("INSERT INTO items (chat_id,message_id,src_key,url,original_url,title,one_liner,key_points,list_items,cautions,selected_tag,importance,platform,status,notion_page_id,created_at) VALUES (42,1,'k1','https://x.y/1','https://x.y/1',?,?,?,?,?,'AI 新聞','高','IG','已歸檔','aaaa-bbbb','2026-01-01T00:00:00Z')")
    .run(BAD.title, BAD.one_liner, JSON.stringify(BAD.key_points), JSON.stringify(BAD.list_items), JSON.stringify(BAD.cautions));
  db.raw.prepare("UPDATE items SET depth='短讀', depth_rubric=3").run();
  return db.raw.prepare("SELECT id FROM items").get().id;
}

describe("送出文字不含半形 /指令（D1 仍存原文）", () => {
  it("確認卡：標題、一句話、重點轉換；D1 原文不動", async () => {
    const db = makeDb(), d = makeDeps({ summarize: async () => BAD });
    await handleUpdate(msg("https://example.com/post"), ENV(db), d);
    const t = allText(d);
    expect(t).toContain("／boost");
    expect(t).not.toMatch(CMD);
    expect(t).toContain("https://example.com/post");
    expect(db.raw.prepare("SELECT title FROM items").get().title).toBe(BAD.title);
  });
  it("每日推播卡", async () => {
    const db = makeDb(), d = makeDeps();
    seed(db);
    await runScheduled({ scheduledTime: AT.daily }, ENV(db), d);
    expect(d.sent).toHaveLength(1);
    expect(d.sent[0].text).toContain("／boost");
    expect(d.sent[0].text).not.toMatch(CMD);
    expect(d.sent[0].text).toContain("and/or 1/2 https://a.com/boost");
  });
  it("/read 清單與導讀卡（含清單、注意事項）", async () => {
    const db = makeDb(), d = makeDeps();
    d.edits = [];
    spyEdit(d, async (c, m, t) => d.edits.push(t));
    const id = seed(db);
    await handleUpdate(cb("rl:q:高"), ENV(db), d);
    await handleUpdate(cb(`rv:${id}`), ENV(db), d);
    const t = allText(d) + d.edits.join("\n");
    expect(t).toContain("／boost");
    expect(t).toContain("步驟 ／ship");
    expect(t).toContain("勿用 ／teamwork");
    expect(t).not.toMatch(CMD);
  });
  it("深讀時段、/pending 清單", async () => {
    const db = makeDb(), d = makeDeps();
    const id = seed(db);
    db.raw.prepare("UPDATE items SET depth='深讀' WHERE id=?").run(id);
    await runScheduled({ scheduledTime: AT.deepTue }, ENV(db), d);
    db.raw.prepare("UPDATE items SET status='待確認' WHERE id=?").run(id);
    await handleUpdate(msg("/pending"), ENV(db), d);
    await handleUpdate(msg("/remove"), ENV(db), d);
    const t = allText(d);
    expect(t).toContain("／boost");
    expect(t).not.toMatch(CMD);
  });
  it("Bot 自己的 /help 指令不轉換", async () => {
    const db = makeDb(), d = makeDeps();
    await handleUpdate(msg("/help"), ENV(db), d);
    expect(d.sent[0].text).toMatch(CMD);
  });
});
