import { describe, it, expect, vi, afterEach } from "vitest";
import { handleUpdate, HELP } from "../src/handler.js";
import { COPY } from "../src/copy.js";
import { COMMANDS, MENU_COMMANDS } from "../src/commands.js";
import { extractCourses, normalizeCourses, COURSE_SUMMARY_MAX, COURSE_MAX } from "../src/gemini.js";
import { readingKeyboard, pushKeyboard, formatDeepSession, deepSessionKeyboard } from "../src/reading.js";
import { runScheduled } from "../src/scheduled.js";
import { PICK_PAGE } from "../src/learn.js";
import { makeDb, makeDeps, ENV, msg, AT } from "./helpers.js";

const B = COPY.buttons;
afterEach(() => vi.unstubAllGlobals());

let n = 0;
function add(db, o = {}) {
  n++;
  db.raw.prepare("INSERT INTO items (chat_id,message_id,src_key,url,original_url,title,one_liner,key_points,list_items,cautions,selected_tag,importance,platform,status,notion_page_id,created_at,raw_text,content_type) VALUES (42,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(n, "L" + n, `https://x.y/${n}`, `https://x.y/${n}`, o.title ?? `免費課程清單${n}`, "一句話", "[]", JSON.stringify(o.list ?? []), "[]", "AI 新聞", "中", "IG", o.status ?? "已歸檔", `pg${n}-bbbb`, "2026-01-01T00:00:00Z", o.raw === undefined ? "課程目錄原文" : o.raw, o.type ?? "資源清單");
  const id = db.raw.prepare("SELECT id FROM items WHERE src_key=?").get("L" + n).id;
  db.raw.prepare("UPDATE items SET depth=?, depth_rubric=3 WHERE id=?").run(o.depth ?? "短讀", id);
  return id;
}
const COURSES = (k) => Array.from({ length: k }, (_, i) => ({ name: `課程${i + 1}`, summary: `教你第 ${i + 1} 件事` }));
const cbq = (data, mid = 900) => ({ callback_query: { id: "c", from: { id: 42 }, data, message: { message_id: mid, chat: { id: 42 } } } });
function setup(courses = COURSES(3)) {
  const db = makeDb(), d = makeDeps();
  d.answers = []; d.edits = [];
  d.extract = vi.fn(async () => courses);
  d.extractCourses = d.extract;
  d.tg.answerCallback = async (_i, t) => d.answers.push(t);
  const base = d.tg.editText;
  d.tg.editText = async (c, m, t, k) => { await base(c, m, t, k); d.edits.push({ m, t, k }); };
  return { db, d, env: ENV(db) };
}
const learnRows = (db) => db.raw.prepare("SELECT * FROM learn_items ORDER BY id").all();
const press = (s, data, mid) => handleUpdate(cbq(data, mid), s.env, s.d);
const btns = (markup) => markup.inline_keyboard.flat();
const action = /（([^（）]{2,6})）/g;
const okActions = (t) => [...t.matchAll(action)].every((a) => a.index === 0 || a.index + a[0].length === t.length) && [...t.matchAll(action)].length <= 1;

describe("拆課 extractCourses", () => {
  const stubGemini = (courses) => {
    const f = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({ courses }) }] } }] }) }));
    vi.stubGlobal("fetch", f);
    return f;
  };
  it("摘要最多 30 字、不含連結；schema 要求 courses 陣列", async () => {
    const f = stubGemini([
      { name: "Python 入門 https://a.b/c", summary: "一二三四五六七八九十".repeat(5) + " www.x.com" },
      { name: "機器學習", summary: "看 https://x.y/z 了解模型" },
    ]);
    const r = await extractCourses({ GEMINI_API_KEY: "k" }, "原文");
    expect(r).toHaveLength(2);
    for (const c of r) {
      expect([...c.summary].length).toBeLessThanOrEqual(COURSE_SUMMARY_MAX);
      expect(c.name + c.summary).not.toMatch(/https?:|www\./);
    }
    expect(r[0].name).toBe("Python 入門");
    const body = JSON.parse(f.mock.calls[0][1].body);
    expect(body.generationConfig.responseJsonSchema.properties.courses.type).toBe("array");
    expect(f).toHaveBeenCalledTimes(1); // 單次呼叫
  });
  it("同名只留一筆、沒課名丟掉、最多 20 門、壞格式回空陣列", () => {
    expect(normalizeCourses({ courses: [{ name: "A", summary: "x" }, { name: "A", summary: "y" }, { name: "  ", summary: "z" }, { name: "B" }] }).map((c) => c.name)).toEqual(["A", "B"]);
    expect(normalizeCourses({ courses: Array.from({ length: 40 }, (_, i) => ({ name: `c${i}`, summary: "s" })) })).toHaveLength(COURSE_MAX);
    for (const bad of [null, {}, { courses: "x" }, { courses: [null, 1] }]) expect(normalizeCourses(bad)).toEqual([]);
  });
  it("原文是空的就不呼叫 Gemini", async () => {
    const f = stubGemini([]);
    expect(await extractCourses({ GEMINI_API_KEY: "k" }, "  ")).toEqual([]);
    expect(f).not.toHaveBeenCalled();
  });
});

describe("📚 挑課按鈕只在資源清單類出現", () => {
  const item = (type, id = 7) => ({ id, content_type: type, importance: "中", depth: "短讀" });
  it("/read 導讀卡與深讀時段導讀卡", () => {
    for (const ctx of ["r", "p"]) {
      expect(btns(readingKeyboard(item("資源清單"), ctx)).map((b) => b.callback_data)).toContain("lc:7");
      for (const t of ["新聞資訊", "工具教學", "工具介紹", "概念課程", "觀點心得", null]) expect(btns(readingKeyboard(item(t), ctx)).map((b) => b.callback_data)).not.toContain("lc:7");
    }
  });
  it("每日推播卡：只有清單類那則有，編號對應；沒有清單類就沒有這一列", () => {
    const kb = pushKeyboard([item("新聞資訊", 1), item("資源清單", 2), item("資源清單", 3)]);
    expect(btns(kb).filter((b) => b.callback_data.startsWith("lc:")).map((b) => [b.text, b.callback_data])).toEqual([[B.pickCoursesN(2), "lc:2"], [B.pickCoursesN(3), "lc:3"]]);
    const none = pushKeyboard([item("新聞資訊", 1), item("工具教學", 2)]);
    expect(btns(none).some((b) => b.callback_data.startsWith("lc:"))).toBe(false);
    expect(none.inline_keyboard).toHaveLength(3); // 兩則各一列＋編輯列，沒有挑課列
  });
  it("實際每日推播：清單類那則的卡片有按鈕，處理掉這則後按鈕跟著消失", async () => {
    const s = setup();
    const a = add(s.db, { type: "新聞資訊" }), b = add(s.db);
    await runScheduled({ scheduledTime: AT.daily }, s.env, s.d);
    const kb = s.d.sent[0].extra.reply_markup;
    expect(btns(kb).map((x) => x.callback_data)).toContain(`lc:${b}`);
    expect(btns(kb).map((x) => x.callback_data)).not.toContain(`lc:${a}`);
    let marks;
    s.d.tg.editReplyMarkup = async (c, m, k) => { marks = k; };
    const mid = s.db.raw.prepare("SELECT push_message_id m FROM items WHERE id=?").get(b).m;
    await handleUpdate({ callback_query: { id: "c", from: { id: 42 }, data: `rr:${b}:d`, message: { message_id: mid, chat: { id: 42 }, reply_markup: kb } } }, s.env, s.d);
    expect(btns(marks).map((x) => x.callback_data)).not.toContain(`lc:${b}`);
  });
});

describe("挑課面板：先選再存", () => {
  it("第一次按才拆課並暫存；第二次按不再呼叫 Gemini", async () => {
    const s = setup();
    const id = add(s.db);
    await press(s, `lc:${id}`);
    expect(s.d.extract).toHaveBeenCalledTimes(1);
    expect(JSON.parse(s.db.raw.prepare("SELECT courses_json c FROM items WHERE id=?").get(id).c)).toHaveLength(3);
    expect(s.d.sent).toHaveLength(1);
    expect(s.d.sent[0].text.startsWith(COPY.persona.learnPick)).toBe(true);
    expect(s.d.sent[0].text).toContain("☐ 1. 課程1");
    await press(s, `lc:${id}`);
    expect(s.d.extract).toHaveBeenCalledTimes(1);
    expect(s.d.sent).toHaveLength(2);
    // 拆課記一筆呼叫事件（估免費層用量）
    expect(s.db.raw.prepare("SELECT COUNT(*) n FROM events WHERE type='summarize_call' AND item_id=?").get(id).n).toBe(1);
  });
  it("點課程只切換 ☑／☐，不按「存入」不寫入 learn_items", async () => {
    const s = setup();
    const id = add(s.db);
    await press(s, `lc:${id}`);
    let kb = s.d.sent[0].extra.reply_markup;
    const toggle = btns(kb)[0].callback_data; // 勾第 1 門
    await press(s, toggle, 900);
    expect(s.d.edits.at(-1).t).toContain("☑ 1. 課程1");
    expect(s.d.edits.at(-1).t).toContain("已勾 1 門");
    kb = s.d.edits.at(-1).k;
    await press(s, btns(kb)[1].callback_data, 900); // 再勾第 2 門
    expect(s.d.edits.at(-1).t).toContain("已勾 2 門");
    await press(s, btns(s.d.edits.at(-1).k)[0].callback_data, 900); // 取消第 1 門
    expect(s.d.edits.at(-1).t).toContain("☐ 1. 課程1");
    expect(s.d.edits.at(-1).t).toContain("☑ 2. 課程2");
    expect(learnRows(s.db)).toHaveLength(0);
  });
  it("按「存入」才寫入，只寫勾的；存好後顯示去 /learn", async () => {
    const s = setup();
    const id = add(s.db);
    await press(s, `lc:${id}`);
    let kb = s.d.sent[0].extra.reply_markup;
    await press(s, btns(kb)[0].callback_data, 900);
    kb = s.d.edits.at(-1).k;
    await press(s, btns(kb)[2].callback_data, 900);
    kb = s.d.edits.at(-1).k;
    const save = btns(kb).find((b) => b.text === B.learnSave(2));
    expect(save).toBeTruthy();
    await press(s, save.callback_data, 900);
    const rows = learnRows(s.db);
    expect(rows.map((r) => [r.name, r.summary, r.status, r.source_item_id, r.chat_id])).toEqual([["課程1", "教你第 1 件事", "待學", id, 42], ["課程3", "教你第 3 件事", "待學", id, 42]]);
    expect(rows.every((r) => r.started_at === null && r.done_at === null && r.created_at)).toBe(true);
    expect(s.d.edits.at(-1).t).toBe(COPY.persona.learnSaved(2, 0));
    expect(btns(s.d.edits.at(-1).k)[0].callback_data).toBe("ll:0");
  });
  it("一門都沒勾就按存入：提示、不寫入", async () => {
    const s = setup();
    const id = add(s.db);
    await press(s, `lc:${id}`);
    await press(s, `lk:${id}:0`, 900);
    expect(s.d.answers.at(-1)).toBe(COPY.msg.learnPickNone);
    expect(learnRows(s.db)).toHaveLength(0);
  });
  it("重複存同一門課會略過（連點存入、或再開一次面板）", async () => {
    const s = setup();
    const id = add(s.db);
    await press(s, `lc:${id}`);
    await press(s, `lk:${id}:3`, 900); // 勾第 1、2 門
    await press(s, `lk:${id}:3`, 900); // 重複
    expect(learnRows(s.db)).toHaveLength(2);
    expect(s.d.edits.at(-1).t).toBe(COPY.persona.learnSaved(0, 2));
    // 再開面板：已存的標示［已存］；勾 2、3 門只多存第 3 門
    await press(s, `lc:${id}`);
    expect(s.d.sent.at(-1).text).toContain("課程1" + COPY.msg.learnPickSaved);
    await press(s, `lk:${id}:6`, 901);
    expect(learnRows(s.db).map((r) => r.name)).toEqual(["課程1", "課程2", "課程3"]);
    expect(s.d.edits.at(-1).t).toBe(COPY.persona.learnSaved(1, 1));
  });
  it("取消：不寫入，面板收起", async () => {
    const s = setup();
    const id = add(s.db);
    await press(s, `lc:${id}`);
    await press(s, `lq:${id}`, 900);
    expect(s.d.edits.at(-1).t).toBe(COPY.persona.learnCancelled);
    expect(learnRows(s.db)).toHaveLength(0);
  });
  it("超過 8 門分頁：翻頁保留勾選，第二頁的課也能存", async () => {
    const s = setup(COURSES(11));
    const id = add(s.db);
    await press(s, `lc:${id}`);
    const first = s.d.sent[0];
    expect(first.text).toContain("第 1／2 頁，共 11 門");
    expect(first.text).toContain("8. 課程8");
    expect(first.text).not.toContain("9. 課程9");
    expect(btns(first.extra.reply_markup).filter((b) => b.callback_data.startsWith("lt:") && /^[☐☑]/.test(b.text))).toHaveLength(PICK_PAGE);
    await press(s, btns(first.extra.reply_markup)[0].callback_data, 900); // 勾第 1 門
    let kb = s.d.edits.at(-1).k;
    await press(s, btns(kb).find((b) => b.text === B.next).callback_data, 900);
    expect(s.d.edits.at(-1).t).toContain("9. 課程9");
    expect(s.d.edits.at(-1).t).toContain("已勾 1 門");
    kb = s.d.edits.at(-1).k;
    expect(btns(kb).some((b) => b.text === B.next)).toBe(false);
    await press(s, btns(kb)[2].callback_data, 900); // 勾第 11 門
    kb = s.d.edits.at(-1).k;
    await press(s, btns(kb).find((b) => b.text === B.learnSave(2)).callback_data, 900);
    expect(learnRows(s.db).map((r) => r.name)).toEqual(["課程1", "課程11"]);
    for (const e of [first.text, ...s.d.edits.map((x) => x.t)]) expect(okActions(e)).toBe(true);
  });
  it("抓不到內容、拆不出課、Gemini 失敗：回一句提示，不顯示空清單，也不暫存", async () => {
    const empty = setup();
    const a = add(empty.db, { raw: null });
    await press(empty, `lc:${a}`);
    expect(empty.d.extract).not.toHaveBeenCalled();
    expect(empty.d.sent.map((m) => m.text)).toEqual([COPY.persona.learnNoCourses]);
    expect(btns(empty.d.sent[0].extra.reply_markup).map((x) => x.callback_data)).toEqual([`lm:${a}`]);

    const none = setup([]);
    const b = add(none.db);
    await press(none, `lc:${b}`);
    expect(none.d.sent.map((m) => m.text)).toEqual([COPY.persona.learnNoCourses]);
    expect(btns(none.d.sent[0].extra.reply_markup).map((x) => [x.text, x.callback_data])).toEqual([[B.learnAddOne, `lm:${b}`]]); // 失敗提示帶「✏️ 補一門」
    expect(none.db.raw.prepare("SELECT courses_json c FROM items WHERE id=?").get(b).c).toBeNull();

    const bad = setup();
    bad.d.extractCourses = async () => { throw Object.assign(new Error("x"), { status: 429 }); };
    const c = add(bad.db);
    await press(bad, `lc:${c}`);
    expect(bad.d.sent.map((m) => m.text)).toEqual([COPY.persona.quota]);
    expect(bad.db.raw.prepare("SELECT courses_json c FROM items WHERE id=?").get(c).c).toBeNull();
  });
  it("只有原文是空、但摘要有整理出清單（補過截圖）時，用清單拆課", async () => {
    const s = setup();
    const id = add(s.db, { raw: null, list: ["課A", "課B"] });
    await press(s, `lc:${id}`);
    expect(s.d.extract).toHaveBeenCalledTimes(1);
    expect(s.d.extract.mock.calls[0][1]).toContain("課A");
  });
  it("非資源清單的項目：不拆課", async () => {
    const s = setup();
    const id = add(s.db, { type: "新聞資訊" });
    await press(s, `lc:${id}`);
    expect(s.d.extract).not.toHaveBeenCalled();
    expect(s.d.sent).toHaveLength(0);
    expect(s.d.answers.at(-1)).toBe(COPY.msg.learnPickNotLearnable);
  });
});

function seed(db, k, srcId) {
  const src = srcId ?? add(db, { title: "免費課程大全" });
  const now = "2026-12-01T00:00:00Z";
  for (let i = 1; i <= k; i++) db.raw.prepare("INSERT INTO learn_items (chat_id,source_item_id,name,summary,status,created_at) VALUES (42,?,?,?,?,?)").run(src, `課${i}`, `摘要${i}`, "待學", `2026-12-01T00:00:${String(i).padStart(2, "0")}Z`);
  return src;
}

describe("/learn", () => {
  it("沒有課：提示怎麼加；有課：每頁 5 筆，有「下五筆」，翻頁原地更新", async () => {
    const s = setup();
    await handleUpdate(msg("/learn"), s.env, s.d);
    expect(s.d.sent[0].text).toBe(COPY.persona.learnEmpty);
    seed(s.db, 7);
    await handleUpdate(msg("/learn"), s.env, s.d);
    const m = s.d.sent[1];
    expect(m.text.startsWith(COPY.persona.learnOpen)).toBe(true);
    expect(m.text).toContain("5. 課5");
    expect(m.text).not.toContain("6. 課6");
    expect(m.text).toContain("第 1／2 頁，共 7 門");
    const kb = btns(m.extra.reply_markup);
    expect(kb.filter((b) => b.callback_data.startsWith("lv:"))).toHaveLength(5);
    const next = kb.find((b) => b.text === B.learnNext);
    expect(next).toBeTruthy();
    expect(kb.some((b) => b.text === B.learnPrev)).toBe(false);
    await press(s, next.callback_data, m.message_id);
    expect(s.d.edits.at(-1).t).toContain("6. 課6");
    expect(s.d.edits.at(-1).t).toContain("第 2／2 頁，共 7 門");
    expect(btns(s.d.edits.at(-1).k).some((b) => b.text === B.learnNext)).toBe(false);
    expect(btns(s.d.edits.at(-1).k).some((b) => b.text === B.learnPrev)).toBe(true);
  });
  it("點一門課：名稱、摘要、來源文章標題與原文章連結、開始學／學完了／移除", async () => {
    const s = setup();
    const src = seed(s.db, 2);
    const row = s.db.raw.prepare("SELECT id FROM learn_items WHERE name='課1'").get();
    await press(s, `lv:${row.id}:0`, 905);
    const e = s.d.edits.at(-1);
    expect(e.t).toContain("📚 課1");
    expect(e.t).toContain("摘要1");
    expect(e.t).toContain("來源：免費課程大全");
    expect(e.t).toContain(`🔗 ${s.db.raw.prepare("SELECT original_url u FROM items WHERE id=?").get(src).u}`);
    const texts = btns(e.k).map((b) => b.text);
    expect(texts).toEqual(expect.arrayContaining([B.learnStart, B.learnFinish, B.learnRemove]));
    expect(btns(e.k).find((b) => b.url)?.url).toMatch(/^https:\/\/x\.y\//);
    // AI 挑課存進來的課沒有課程連結（url 為空），詳情不顯示課程連結列
    expect(s.db.raw.prepare("SELECT url FROM learn_items WHERE id=?").get(row.id).url).toBeNull();
    expect(e.t).not.toContain("課程連結");
  });
  it("開始學：待學 → 學習中（記 started_at），清單上標 🚧、開始學鈕消失", async () => {
    const s = setup();
    seed(s.db, 2);
    const id = s.db.raw.prepare("SELECT id FROM learn_items WHERE name='課2'").get().id;
    await press(s, `la:${id}:0`, 905);
    const r = s.db.raw.prepare("SELECT * FROM learn_items WHERE id=?").get(id);
    expect(r.status).toBe("學習中");
    expect(r.started_at).toBeTruthy();
    expect(s.d.answers.at(-1)).toBe(COPY.persona.learnStarted);
    expect(btns(s.d.edits.at(-1).k).some((b) => b.text === B.learnStart)).toBe(false);
    // 學習中的課排在清單最前面
    await handleUpdate(msg("/learn"), s.env, s.d);
    expect(s.d.sent.at(-1).text).toContain("1. 🚧 課2");
    // 再按一次不會改 started_at
    await press(s, `la:${id}:0`, 905);
    expect(s.db.raw.prepare("SELECT started_at s FROM learn_items WHERE id=?").get(id).s).toBe(r.started_at);
  });
  it("學完了：狀態變學完（記 done_at），從清單消失", async () => {
    const s = setup();
    seed(s.db, 2);
    const id = s.db.raw.prepare("SELECT id FROM learn_items WHERE name='課1'").get().id;
    await press(s, `ld:${id}:0`, 905);
    const r = s.db.raw.prepare("SELECT * FROM learn_items WHERE id=?").get(id);
    expect([r.status, !!r.done_at]).toEqual(["學完", true]);
    expect(s.d.edits.at(-1).t.startsWith(COPY.persona.learnFinished)).toBe(true);
    await handleUpdate(msg("/learn"), s.env, s.d);
    expect(s.d.sent.at(-1).text).not.toContain("課1");
    expect(s.d.sent.at(-1).text).toContain("課2");
    // 已學完的舊詳情卡再按：提示不在了
    await press(s, `ld:${id}:0`, 905);
    expect(s.d.answers.at(-1)).toBe(COPY.msg.learnGone);
  });
  it("移除：先確認，確定才刪；返回不刪", async () => {
    const s = setup();
    seed(s.db, 2);
    const id = s.db.raw.prepare("SELECT id FROM learn_items WHERE name='課1'").get().id;
    await press(s, `lr:${id}:0`, 905);
    expect(s.d.edits.at(-1).t).toBe(COPY.msg.learnRemoveAsk("課1"));
    expect(learnRows(s.db)).toHaveLength(2);
    const ask = s.d.edits.at(-1).k;
    expect(btns(ask).map((b) => b.text)).toEqual([B.confirm, B.back]);
    await press(s, btns(ask)[1].callback_data, 905); // 返回 → 詳情，沒刪
    expect(s.d.edits.at(-1).t).toContain("📚 課1");
    expect(learnRows(s.db)).toHaveLength(2);
    await press(s, btns(ask)[0].callback_data, 905);
    expect(learnRows(s.db).map((r) => r.name)).toEqual(["課2"]);
    expect(s.d.edits.at(-1).t.startsWith(COPY.persona.learnRemoved)).toBe(true);
    await handleUpdate(msg("/learn"), s.env, s.d);
    expect(s.d.sent.at(-1).text).not.toContain("課1");
  });
  it("來源文章被刪或沒有：詳情照樣顯示，不報錯", async () => {
    const s = setup();
    s.db.raw.prepare("INSERT INTO learn_items (chat_id,source_item_id,name,summary,status,created_at) VALUES (42,NULL,'孤兒課','x','待學','2026-12-01T00:00:00Z')").run();
    await press(s, "lv:1:0", 905);
    expect(s.d.edits.at(-1).t).toContain("📚 孤兒課");
    expect(s.d.edits.at(-1).t).not.toContain("來源：");
    expect(btns(s.d.edits.at(-1).k).some((b) => b.url)).toBe(false);
  });
  it("課名裡的 /指令 樣式送出時轉全形", async () => {
    const s = setup();
    s.db.raw.prepare("INSERT INTO learn_items (chat_id,source_item_id,name,summary,status,created_at) VALUES (42,NULL,'用 /init 開始','教 /help','待學','2026-12-01T00:00:00Z')").run();
    await handleUpdate(msg("/learn"), s.env, s.d);
    expect(s.d.sent[0].text).not.toMatch(/\/init|\/help/);
    expect(s.d.sent[0].text).toContain("／init");
  });
});

describe("深讀時段的「📚 學習中」", () => {
  const startLearning = (db, names) => names.forEach((nm, i) => db.raw.prepare("INSERT INTO learn_items (chat_id,source_item_id,name,summary,status,created_at,started_at) VALUES (42,NULL,?,?,?,?,?)").run(nm, `摘要${nm}`, "學習中", "2026-12-01T00:00:00Z", `2026-12-02T00:00:${String(i).padStart(2, "0")}Z`));
  it("在中讀、長讀之外多一區，最多 5 則；待學與學完的不列入", async () => {
    const s = setup();
    add(s.db, { depth: "中讀" });
    startLearning(s.db, ["學1", "學2", "學3", "學4", "學5", "學6"]);
    seed(s.db, 1); // 待學的不算
    s.db.raw.prepare("INSERT INTO learn_items (chat_id,name,status,created_at) VALUES (42,'學完的','學完','2026-12-01T00:00:00Z')").run();
    await runScheduled({ scheduledTime: AT.deepTue }, s.env, s.d);
    const t = s.d.sent[0].text;
    expect(t).toContain("⏱ 中讀");
    expect(t).toContain(COPY.msg.learnDeepHead(5));
    expect(t.indexOf("📚 學習中")).toBeGreaterThan(t.indexOf("⏱ 中讀"));
    for (const k of [1, 2, 3, 4, 5]) expect(t).toContain(`學${k}`);
    expect(t).not.toContain("學6");
    expect(t).not.toContain("學完的");
    expect(t).not.toContain("課1");
    const kb = btns(s.d.sent[0].extra.reply_markup);
    expect(kb.filter((b) => b.callback_data.endsWith(":n") && b.callback_data.startsWith("lv:"))).toHaveLength(5);
    expect(okActions(t)).toBe(true);
  });
  it("只有學習中的課、沒有別的候選也會推；什麼都沒有才不發", async () => {
    const s = setup();
    await runScheduled({ scheduledTime: AT.deepTue }, s.env, s.d);
    expect(s.d.sent).toHaveLength(0);
    startLearning(s.db, ["學1"]);
    await runScheduled({ scheduledTime: AT.deepSat }, s.env, s.d);
    expect(s.d.sent).toHaveLength(1);
    expect(s.d.sent[0].text).toContain("學1");
  });
  it("不算進「進行中上限 2」：進行中已滿 2 則時，學習中的課照列、也不影響滿額判斷", async () => {
    const s = setup();
    const a = add(s.db, { depth: "長讀" }), b = add(s.db, { depth: "中讀" }), c = add(s.db, { depth: "長讀" });
    s.db.raw.prepare("UPDATE items SET in_progress_at='2026-12-01T00:00:00Z' WHERE id IN (?,?)").run(a, b);
    startLearning(s.db, ["學1", "學2", "學3"]);
    await runScheduled({ scheduledTime: AT.deepTue }, s.env, s.d);
    expect(s.d.sent[0].text).toContain("🚧 上次挑的");
    expect(s.d.sent[0].text).toContain("學3");
    // 進行中仍是 2 則，沒有被學習中的課占掉；再挑第 3 則仍被擋
    expect(s.db.raw.prepare("SELECT COUNT(*) n FROM items WHERE in_progress_at IS NOT NULL").get().n).toBe(2);
    await handleUpdate(cbq(`dv:${c}`, 800), s.env, s.d);
    expect(s.d.sent.at(-1).text.startsWith(COPY.persona.deepFull(2))).toBe(true);
    // 反過來：進行中有空位時，學習中的課不占名額
    s.db.raw.prepare("UPDATE items SET in_progress_at=NULL").run();
    await handleUpdate(cbq(`dv:${a}`, 801), s.env, s.d);
    await handleUpdate(cbq(`dv:${b}`, 802), s.env, s.d);
    expect(s.db.raw.prepare("SELECT COUNT(*) n FROM items WHERE in_progress_at IS NOT NULL").get().n).toBe(2);
  });
  it("按「開始學」→ 下一次深讀時段出現；學完了／移除 → 下一次就不見", async () => {
    const s = setup();
    seed(s.db, 2);
    const ids = s.db.raw.prepare("SELECT id FROM learn_items ORDER BY id").all().map((r) => r.id);
    await press(s, `la:${ids[0]}:0`, 905);
    await press(s, `la:${ids[1]}:0`, 905);
    await runScheduled({ scheduledTime: AT.deepTue }, s.env, s.d);
    expect(s.d.sent.at(-1).text).toContain("課1");
    expect(s.d.sent.at(-1).text).toContain("課2");
    await press(s, `ld:${ids[0]}:0`, 905);
    await press(s, `ly:${ids[1]}:0`, 905);
    await runScheduled({ scheduledTime: AT.deepTue }, s.env, s.d);
    expect(s.d.sent).toHaveLength(1); // 沒有候選了，不再發
  });
  it("深讀時段點課名：另外送一則詳情，不改原訊息", async () => {
    const s = setup();
    seed(s.db, 1);
    const id = s.db.raw.prepare("SELECT id FROM learn_items").get().id;
    await press(s, `la:${id}:0`, 905);
    await runScheduled({ scheduledTime: AT.deepTue }, s.env, s.d);
    const before = s.d.sent.length;
    await press(s, `lv:${id}:n`, 950);
    expect(s.d.sent).toHaveLength(before + 1);
    expect(s.d.sent.at(-1).text).toContain("📚 課1");
    expect(btns(s.d.sent.at(-1).extra.reply_markup).map((b) => b.text)).toEqual(expect.arrayContaining([B.learnFinish, B.learnRemove]));
  });
  it("formatDeepSession／deepSessionKeyboard 不帶學習中時維持原樣", () => {
    const t = formatDeepSession([], [], [], new Date());
    expect(t).not.toContain("學習中");
    expect(deepSessionKeyboard([], [], []).inline_keyboard).toEqual([]);
  });
});

describe("指令清單單一來源", () => {
  it("/learn 在選單與 /help 都有，且不提 Notion", () => {
    const c = COMMANDS.find((x) => x.command === "learn");
    expect(c).toBeTruthy();
    expect(MENU_COMMANDS.find((m) => m.command === "learn").description).toBe(c.menu);
    expect(HELP).toContain("/learn");
    expect(HELP).toContain(c.help);
    for (const t of [c.menu, c.help, ...Object.values(COPY.persona).filter((v) => typeof v === "string" && v.includes("小本本"))]) expect(t).not.toContain("Notion");
  });
  it("學習流程送出的每則訊息：括號動作最多 1 個、只在句首句尾", async () => {
    const s = setup();
    const id = add(s.db);
    await press(s, `lc:${id}`);
    await press(s, `lk:${id}:5`, 900);
    await handleUpdate(msg("/learn"), s.env, s.d);
    const l = s.db.raw.prepare("SELECT id FROM learn_items").get().id;
    for (const data of [`lv:${l}:0`, `la:${l}:0`, `lr:${l}:0`, `ly:${l}:0`]) await press(s, data, 905);
    for (const t of [...s.d.sent.map((m) => m.text), ...s.d.edits.map((e) => e.t)]) expect(okActions(t), t).toBe(true);
  });
});
