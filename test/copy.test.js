import { describe, it, expect, afterEach, vi } from "vitest";
import { COPY, setRandom, say, dayOrdinal, weekOrdinal, sessionOrdinal, dailyOpen, deepOpen, weeklyOpen } from "../src/copy.js";
import { handleUpdate } from "../src/handler.js";
import { runScheduled } from "../src/scheduled.js";
import { buildDigest } from "../src/digest.js";
import { COMMANDS, MENU_COMMANDS, HELP_LINES } from "../src/commands.js";
import { HELP } from "../src/handler.js";
import { makeDb, makeDeps, ENV, msg } from "./helpers.js";

afterEach(() => setRandom(null));

// ───────────── 掃整個文案模組 ─────────────

/** 展開 COPY 的所有葉節點：字串、輪替池、函式（以 3 與「樣本」當參數呼叫；回 null 表示不適用） */
function leaves(node, path = "COPY", out = []) {
  if (typeof node === "string") out.push({ path, text: node });
  else if (typeof node === "function") {
    for (const args of [[3, 2, 1], ["樣本", "樣本", "樣本"], [1, 1, 0], [1, 0, 1]]) {
      const v = node(...args);
      if (typeof v === "string") out.push({ path: `${path}(${args.join(",")})`, text: v });
      else if (v != null) throw new Error(`${path} 只能回傳字串或 null`);
    }
  } else if (Array.isArray(node)) node.forEach((e, i) => leaves(e, `${path}[${i}]`, out));
  else if (node && typeof node === "object") for (const [k, v] of Object.entries(node)) leaves(v, `${path}.${k}`, out);
  else throw new Error(`${path} 不是字串、陣列、函式或物件`);
  return out;
}
const ALL = leaves(COPY);
const inGroup = (g) => ALL.filter((l) => l.path.startsWith(`COPY.${g}`));
const ACTION = /（([^（）]{2,6})）/g;
const actions = (t) => [...t.matchAll(ACTION)];

const BANNED = ["太棒了！", "繼續保持！", "已成功為您", "為您的知識庫增添", "希望這對你有幫助"];

describe("文案模組掃描：鐵則", () => {
  it("有內容、不重複葉節點結構錯誤", () => expect(ALL.length).toBeGreaterThan(100));

  it("禁用詞不得出現", () => {
    for (const { path, text } of ALL) for (const w of BANNED) expect(text, path).not.toContain(w);
  });

  it("括號動作：一則最多 1 個、2–6 字、只在句首或句尾", () => {
    for (const { path, text } of ALL) {
      const m = actions(text);
      expect(m.length, `${path}：${text}`).toBeLessThanOrEqual(1);
      for (const a of m) {
        expect(a[1].length).toBeGreaterThanOrEqual(2);
        expect(a[1].length).toBeLessThanOrEqual(6);
        const at = a.index, end = at + a[0].length;
        expect(at === 0 || end === text.length, `${path} 括號動作要在句首或句尾：${text}`).toBe(true);
      }
    }
  });

  it("人設文案每則都以括號動作開頭；按鈕與指令清單不放括號動作", () => {
    for (const { path, text } of inGroup("persona")) expect(actions(text).length === 1 && actions(text)[0].index === 0, `${path}：${text}`).toBe(true);
    for (const { path, text } of [...inGroup("buttons"), ...inGroup("commands")]) expect(actions(text), `${path}：${text}`).toHaveLength(0);
  });

  it("不報總積欠數：剛收藏與每日推播不出現累積／未讀／昨天沒看", () => {
    const keys = ["confirmOpen", "archived", "cancelled", "dailyOpen", "dayDone"];
    for (const k of keys) for (const { path, text } of inGroup(`persona.${k}`)) expect(text, path).not.toMatch(/累積|積欠|未讀|昨天|待閱讀|欠|壓著/);
  });

  it("「下次再說」完全中性：不數次數、不提醒延後、不責備", () => {
    for (const { path, text } of inGroup("persona.snooze")) {
      expect(text, path).not.toMatch(/\d|第.次|幾次|次數|已經|又|拖|延後|還是|仍/);
    }
    for (const { path, text } of [{ path: "msg.snoozeKeepsProgress", text: COPY.msg.snoozeKeepsProgress }]) expect(text, path).not.toMatch(/\d|次數|幾次/);
  });

  it("「放生」不惋惜、不二次確認", () => {
    for (const { path, text } of inGroup("persona.release")) expect(text, path).not.toMatch(/確定|可惜|惋惜|嘆|垂耳|真的要|再想想|捨不得|\?|？/);
  });

  it("低能量週文案：沒有數字、不出現「0 則」、不拿上週比較；有進度的週不出現上週比較", () => {
    for (const { path, text } of inGroup("persona.weeklyLow")) expect(text, path).not.toMatch(/\d|0 則|上週|比.*週|落後|只有/);
    for (const { path, text } of inGroup("persona.weeklyProgress")) expect(text, path).not.toMatch(/上週|落後|只有|才|竟然/);
  });

  it("有進度週：看完與放生並列為正向成果，缺的那一邊不寫成「0 則」", () => {
    const both = leaves(COPY.persona.weeklyProgress[0](5, 3, 2)).map((l) => l.text).join();
    expect(both).toContain("看完 3 則");
    expect(both).toContain("放生 2 則");
    for (const f of COPY.persona.weeklyProgress) {
      expect(f(2, 2, 0)).not.toContain("0 則");
      expect(f(2, 0, 2)).not.toContain("0 則");
      expect(f(2, 0, 2)).toContain("放生");
      expect(f(2, 2, 0)).toMatch(/看/);
    }
  });

  it("每日開場的則數是當天推的則數，不是總積欠", () => {
    for (const n of [1, 2, 3]) {
      const t = dailyOpen(n, new Date("2026-12-08T00:00:00Z"));
      expect(t).not.toMatch(/累積|未讀/);
    }
  });

  it("按鈕文字單一來源：選單、/help 與 COMMANDS 一致", () => {
    expect(COMMANDS).toBe(COPY.commands);
    for (const c of COMMANDS) {
      expect(MENU_COMMANDS.find((m) => m.command === c.command).description).toBe(c.menu);
      expect(HELP_LINES).toContain(`/${c.command}`);
      expect(HELP).toContain(c.help);
    }
    expect(HELP.startsWith(COPY.persona.helpOpen)).toBe(true);
    // /help、/start、選單說明不提 Notion（目前只有 owner 使用）
    for (const t of [HELP, COPY.persona.start, COPY.persona.helpOpen, COPY.msg.helpTips, ...COMMANDS.flatMap((c) => [c.menu, c.help])]) expect(t).not.toContain("Notion");
  });
});

// ───────────── 輪替 ─────────────

describe("輪替池", () => {
  it("高頻池：不連續兩次同一句（隨機固定在同一個值也一樣）", () => {
    for (const fixed of [0, 0.5, 0.99999, 0]) {
      setRandom(() => fixed);
      for (const pool of [COPY.persona.confirmOpen, COPY.persona.archived, COPY.persona.read, COPY.persona.release, COPY.persona.snooze]) {
        let prev = null;
        for (let i = 0; i < 20; i++) { const s = say("t:" + pool[0], pool); expect(s).not.toBe(prev); prev = s; }
      }
    }
  });
  it("隨機池：真的會輪到每一句", () => {
    const seen = new Set();
    let i = 0;
    setRandom(() => [0.1, 0.5, 0.9][i++ % 3]);
    for (let k = 0; k < 12; k++) seen.add(say("k", COPY.persona.release));
    expect(seen.size).toBe(COPY.persona.release.length);
  });
  it("每日開場依日期輪替：連續 30 天不連續兩天同一句；n<3 時不出現「三張卡」", () => {
    let prev = null;
    for (let d = 0; d < 30; d++) {
      const t = dailyOpen(3, new Date(Date.UTC(2026, 11, 1 + d, 0, 0)));
      expect(t).not.toBe(prev); prev = t;
    }
    for (let d = 0; d < 9; d++) expect(dailyOpen(2, new Date(Date.UTC(2026, 11, 1 + d))).includes("三張卡")).toBe(false);
  });
  it("深讀時段依時段序號輪替：週二→週四→週六→下週二都不同句", () => {
    // 台灣 2026-12-08 週二 20:30、12-10 週四、12-12 週六、12-15 週二
    const at = (d, h, m = 0) => new Date(Date.UTC(2026, 11, d, h, m));
    const slots = [at(8, 12, 30), at(10, 12, 30), at(12, 2), at(15, 12, 30), at(17, 12, 30), at(19, 2)];
    const ords = slots.map(sessionOrdinal);
    for (let i = 1; i < ords.length; i++) expect(ords[i] - ords[i - 1]).toBe(1);
    for (let i = 1; i < slots.length; i++) expect(deepOpen(slots[i])).not.toBe(deepOpen(slots[i - 1]));
  });
  it("週日彙整依週序號輪替（有進度與低能量各自連續週不同句）", () => {
    for (const [r, dr] of [[2, 1], [0, 0]]) {
      let prev = null;
      for (let w = 0; w < 6; w++) {
        const t = weeklyOpen(r, dr, new Date(Date.UTC(2026, 11, 6 + 7 * w, 1))); // 每週日 09:00（台灣）
        expect(t).not.toBe(prev); prev = t;
      }
    }
    expect(weekOrdinal(new Date("2026-12-07T01:00:00Z"))).toBe(weekOrdinal(new Date("2026-12-13T10:00:00Z"))); // 週一～週日同一週（台灣時間）
    expect(dayOrdinal(new Date("2026-12-07T15:59:00Z"))).not.toBe(dayOrdinal(new Date("2026-12-07T16:01:00Z"))); // 台灣午夜換日
  });
});

// ───────────── 場景整合：實際送出的訊息 ─────────────

let n = 0;
function add(db, o = {}) {
  n++;
  db.raw.prepare("INSERT INTO items (chat_id,message_id,src_key,url,original_url,title,one_liner,key_points,list_items,cautions,selected_tag,importance,platform,status,notion_page_id,created_at) VALUES (42,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(n, "c" + n, `https://x.y/${n}`, `https://x.y/${n}`, o.title ?? `標題${n}`, "一句話", JSON.stringify(["p1", "p2"]), "[]", "[]", "AI 新聞", "中", "IG", o.status ?? "已歸檔", `pg${n}-bbbb`, o.at ?? "2026-01-01T00:00:00Z");
  const id = db.raw.prepare("SELECT id FROM items WHERE src_key=?").get("c" + n).id;
  if (o.depth || o.prog) db.raw.prepare("UPDATE items SET depth=?, in_progress_at=? WHERE id=?").run(o.depth ?? null, o.prog ?? null, id);
  return id;
}
const cbq = (data, mid, reply_markup) => ({ callback_query: { id: "c", from: { id: 42 }, data, message: { message_id: mid, chat: { id: 42 }, reply_markup } } });
function setup() {
  const db = makeDb(), d = makeDeps();
  d.answers = []; d.edits = []; d.marks = [];
  d.tg.answerCallback = async (_i, t) => d.answers.push(t);
  d.tg.editText = async (c, m, t) => d.edits.push({ m, t });
  d.tg.editReplyMarkup = async (c, m, k) => d.marks.push({ m, k });
  return { db, d };
}
const startsWithAction = (t) => /^（[^（）]{2,6}）/.test(t);
/** 一則實際送出的訊息：最多 1 個括號動作，而且只在句首或句尾（不插在標題、摘要之間） */
function expectActionRules(text) {
  const m = actions(text);
  expect(m.length, text).toBeLessThanOrEqual(1);
  for (const a of m) expect(a.index === 0 || a.index + a[0].length === text.length || text[a.index - 1] === "\n" && false, text).toBe(true);
}
const pool = (arr) => new Set(arr);

describe("場景：剛收藏", () => {
  it("確認卡開場、歸檔完成、取消都用人設文案；括號動作只在最前面", async () => {
    const { db, d } = setup();
    setRandom(() => 0);
    await handleUpdate(msg("https://example.com/a"), ENV(db), d);
    const card = d.sent[0].text;
    expect(card.startsWith(COPY.persona.confirmOpen[0])).toBe(true);
    expect(card).toContain("📌"); // 後接標題
    expectActionRules(card);
    const id = db.raw.prepare("SELECT id, bot_message_id FROM items").get();
    await handleUpdate(cbq(`t:${id.id}:0`, id.bot_message_id), ENV(db), d);
    await handleUpdate(cbq(`p:${id.id}:高`, id.bot_message_id), ENV(db), d);
    const done = d.sent.at(-1);
    expect(pool(COPY.persona.archived).has(done.text.split("\n")[0])).toBe(true);
    expect(done.extra.reply_markup.inline_keyboard[0].map((b) => b.text)).toEqual([COPY.buttons.notion, COPY.buttons.original]); // 後接 Notion 連結
    expectActionRules(done.text);
  });
  it("高頻：連續收藏兩則，確認卡開場不連續同一句", async () => {
    const { db, d } = setup();
    setRandom(() => 0);
    await handleUpdate(msg("https://example.com/a"), ENV(db), d);
    await handleUpdate(msg("https://example.com/b"), ENV(db), d);
    expect(d.sent[0].text.split("\n")[0]).not.toBe(d.sent[1].text.split("\n")[0]);
  });
  it("不收藏：確認卡取消用「鬆手」、/remove 清單來的用「清掉」", async () => {
    const { db, d } = setup();
    await handleUpdate(msg("https://example.com/a"), ENV(db), d);
    await handleUpdate(cbq("rmy:1", 900), ENV(db), d);
    expect(d.edits.at(-1).t).toBe(COPY.persona.cancelled);
    const e = setup();
    await handleUpdate(msg("https://example.com/b"), ENV(e.db), e.d);
    await handleUpdate(cbq("rmy:1:l", 901), ENV(e.db), e.d);
    expect(e.d.edits.at(-1).t).toBe(COPY.persona.removed);
  });
  it("抓不到網頁：改貼文字提示；系統暫時異常；額度上限", async () => {
    const { db, d } = setup();
    d.fetchPage = async () => ({ ok: false, reason: "HTTP 404" });
    await handleUpdate(msg("https://example.com/a"), ENV(db), d);
    expect(d.sent[0].text.startsWith(COPY.persona.fetchFail)).toBe(true);
    const g = setup();
    g.d.summarize = async () => { throw Object.assign(new Error("x"), { status: 503 }); };
    await handleUpdate(msg("https://example.com/b"), ENV(g.db), g.d);
    expect(g.d.sent[0].text.startsWith(COPY.persona.glitch)).toBe(true);
    const q = setup();
    q.d.summarize = async () => { throw Object.assign(new Error("x"), { status: 429 }); };
    await handleUpdate(msg("https://example.com/c"), ENV(q.db), q.d);
    expect(q.d.sent[0].text.startsWith(COPY.persona.quota)).toBe(true);
    const e = setup();
    e.d.tg.sendMessage = async (c, t) => { if (!e.boom) { e.boom = true; throw new Error("tg down"); } e.d.sent.push({ chat: c, text: t }); return { message_id: 1 }; };
    await handleUpdate(msg("/pending"), ENV(e.db), e.d);
    expect(e.d.sent.at(-1).text).toBe(COPY.persona.glitch);
  });
});

describe("場景：每日推播與三顆按鈕", () => {
  it("每日 08:00：開場在最前面、後接標題；不報總積欠", async () => {
    const { db, d } = setup();
    for (let i = 0; i < 5; i++) add(db);
    await runScheduled({ cron: "0 0 * * *" }, ENV(db), d);
    const t = d.sent[0].text;
    expect(startsWithAction(t)).toBe(true);
    expect(t).toContain("3 則");
    expect(t).not.toMatch(/累積|未讀|積欠|共 5|5 則/);
    expectActionRules(t);
  });

  it("看完了／放生／下次再說：各自的回饋池；放生一次點擊即生效（不二次確認）；下次再說不數次數", async () => {
    const { db, d } = setup();
    const a = add(db), b = add(db), c = add(db);
    await runScheduled({ cron: "0 0 * * *" }, ENV(db), d);
    const mid = db.raw.prepare("SELECT push_message_id m FROM items WHERE id=?").get(a).m;
    let kb = d.sent[0].extra.reply_markup;
    const press = async (data) => { await handleUpdate(cbq(data, mid, kb), ENV(db), d); if (d.marks.length) kb = d.marks.at(-1).k; };
    await press(`rd:${a}:d`);
    expect(pool(COPY.persona.read).has(d.answers.at(-1))).toBe(true);
    await press(`rr:${b}:d`); // 一次點擊就放生
    expect(db.raw.prepare("SELECT status FROM items WHERE id=?").get(b).status).toBe("已放生");
    expect(pool(COPY.persona.release).has(d.answers.at(-1))).toBe(true);
    await press(`sk:${c}`);
    expect(pool(COPY.persona.snooze).has(d.answers.at(-1))).toBe(true);
    expect(d.answers.at(-1)).not.toMatch(/\d|次數|幾次/);
    // 三則的結果列上沒有括號動作（按鈕文字不放動作）
    for (const row of kb.inline_keyboard) for (const b of row) expect(actions(b.text)).toHaveLength(0);
  });

  it("收工短評：3 則都看完或放生就補一句，只觸發一次", async () => {
    const { db, d } = setup();
    const ids = [add(db), add(db), add(db)];
    await runScheduled({ cron: "0 0 * * *" }, ENV(db), d);
    const mid = db.raw.prepare("SELECT push_message_id m FROM items WHERE id=?").get(ids[0]).m;
    let kb = d.sent[0].extra.reply_markup;
    const press = async (data) => { await handleUpdate(cbq(data, mid, kb), ENV(db), d); if (d.marks.length) kb = d.marks.at(-1).k; };
    await press(`rd:${ids[0]}:d`); await press(`rr:${ids[1]}:d`);
    expect(d.sent).toHaveLength(1); // 還沒全清完，沒有短評
    await press(`rd:${ids[2]}:d`);
    expect(d.sent).toHaveLength(2);
    expect(pool(COPY.persona.dayDone.map((f) => f(3))).has(d.sent[1].text)).toBe(true);
    await press(`rd:${ids[2]}:d`); // 舊按鈕重按
    await press(`sk:${ids[2]}`);
    expect(d.sent).toHaveLength(2); // 不會重複觸發
  });

  it("收工短評：有一則「下次再說」就不算收工；也不累計連勝或懲罰", async () => {
    const { db, d } = setup();
    const ids = [add(db), add(db), add(db)];
    await runScheduled({ cron: "0 0 * * *" }, ENV(db), d);
    const mid = db.raw.prepare("SELECT push_message_id m FROM items WHERE id=?").get(ids[0]).m;
    let kb = d.sent[0].extra.reply_markup;
    const press = async (data) => { await handleUpdate(cbq(data, mid, kb), ENV(db), d); if (d.marks.length) kb = d.marks.at(-1).k; };
    await press(`rd:${ids[0]}:d`); await press(`sk:${ids[1]}`); await press(`rd:${ids[2]}:d`);
    expect(d.sent).toHaveLength(1);
  });

  it("只有 1 則的推播：處理完也算當天收工", async () => {
    const { db, d } = setup();
    const a = add(db);
    await runScheduled({ cron: "0 0 * * *" }, ENV(db), d);
    const mid = db.raw.prepare("SELECT push_message_id m FROM items WHERE id=?").get(a).m;
    await handleUpdate(cbq(`rr:${a}:d`, mid, d.sent[0].extra.reply_markup), ENV(db), d);
    expect(d.sent).toHaveLength(2);
  });

  it("/read 展開的導讀卡：看完了／放生的訊息以括號動作開頭、後接標題", async () => {
    const { db, d } = setup();
    const a = add(db, { title: "讀物A" }), b = add(db, { title: "讀物B" });
    await handleUpdate(cbq(`rd:${a}:r`, 700), ENV(db), d);
    await handleUpdate(cbq(`rr:${b}:r`, 701), ENV(db), d);
    expect(d.edits[0].t.split("\n")[1]).toBe("讀物A");
    expect(startsWithAction(d.edits[0].t) && startsWithAction(d.edits[1].t)).toBe(true);
    expect(pool(COPY.persona.release).has(d.edits[1].t.split("\n")[0])).toBe(true);
    expect(d.sent).toHaveLength(0); // /read 不發收工短評
  });
});

describe("場景：深讀時段與上限", () => {
  it("深讀時段推播：開場在最前面，後接清單；不報積欠", async () => {
    const { db, d } = setup();
    add(db, { depth: "深讀" });
    await runScheduled({ event: 0, cron: "30 12 * * TUE,THU" }, ENV(db), d);
    const t = d.sent[0].text;
    expect(startsWithAction(t)).toBe(true);
    expect(COPY.persona.deepOpen.some((p) => t.startsWith(p))).toBe(true);
    expectActionRules(t);
  });
  it("進行中已達 2 則：用「抱不住了」提示", async () => {
    const { db, d } = setup();
    add(db, { depth: "深讀", prog: "2026-02-01T00:00:00Z" }); add(db, { depth: "深讀", prog: "2026-02-02T00:00:00Z" });
    const fresh = add(db, { depth: "深讀" });
    await handleUpdate(cbq(`dv:${fresh}`, 800), ENV(db), d);
    expect(d.sent[0].text.startsWith(COPY.persona.deepFull(2))).toBe(true);
    expectActionRules(d.sent[0].text);
  });
});

describe("場景：週日彙整", () => {
  const ev = (db, id, type, at = new Date().toISOString()) => db.raw.prepare("INSERT INTO events (user_id,item_id,type,source,created_at) VALUES (42,?,?,?,?)").run(id, type, "daily", at);
  it("有進度：看完與放生並列；低能量週：無壓力文案，不出現「0 則」與上週比較", async () => {
    const db = makeDb();
    const a = add(db), b = add(db);
    ev(db, a, "done"); ev(db, b, "released");
    const t = await buildDigest(db);
    expect(startsWithAction(t)).toBe(true);
    expect(t.split("\n")[0]).toMatch(/看(完|了) 1 則/);
    expect(t.split("\n")[0]).toMatch(/放生了? 1 則/);
    expectActionRules(t.split("\n")[0]);

    const low = makeDb();
    add(low); add(low, { status: "待確認" });
    const t2 = await buildDigest(low);
    expect(COPY.persona.weeklyLow.some((p) => t2.startsWith(p))).toBe(true);
    expect(t2).not.toMatch(/0 則|上週|比光存|待閱讀|下文率/);
    expect(t2).not.toMatch(/落後|積/);
    expect(t2).toContain("指令：");
  });
  it("只看完或只放生：另一邊不寫 0", async () => {
    const db = makeDb();
    const a = add(db);
    ev(db, a, "done");
    const t = await buildDigest(db);
    expect(t.split("\n")[0]).not.toContain("0 則");
    expect(t.split("\n")[0]).toContain("看");
  });
});

describe("場景：/start /help /read /pending", () => {
  it("/start、/help、/read、/pending 用人設開場；一則訊息只有一個括號動作", async () => {
    const { db, d } = setup();
    await handleUpdate(msg("/start"), ENV(db), d);
    expect(d.sent[0].text).toBe(COPY.persona.start);
    expect(d.sent[0].extra.reply_markup.inline_keyboard[0][0].text).toBe(COPY.buttons.allCommands);
    await handleUpdate(msg("/help"), ENV(db), d);
    expect(d.sent[1].text.startsWith(COPY.persona.helpOpen)).toBe(true);
    await handleUpdate(msg("/read"), ENV(db), d);
    expect(d.sent[2].text).toBe(COPY.persona.readEmpty);
    add(db);
    await handleUpdate(msg("/read"), ENV(db), d);
    expect(d.sent[3].text).toBe(COPY.persona.readOpen);
    await handleUpdate(msg("/pending"), ENV(db), d);
    expect(d.sent[4].text).toBe(COPY.persona.pendingEmpty);
    add(db, { status: "待確認" });
    await handleUpdate(msg("/pending"), ENV(db), d);
    expect(d.sent[5].text.startsWith(COPY.persona.pendingOpen)).toBe(true);
    for (const s of d.sent) expectActionRules(s.text);
  });
  it("實際送出的每則訊息都沒有「禁用詞」", async () => {
    const { db, d } = setup();
    for (const t of ["/start", "/help", "/read", "/pending", "/weekly", "/remove", "你好"]) await handleUpdate(msg(t), ENV(db), d);
    for (const s of d.sent) for (const w of BANNED) expect(s.text).not.toContain(w);
  });
});
