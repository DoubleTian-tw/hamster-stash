import { describe, it, expect, vi } from "vitest";
import { handleUpdate, HELP } from "../src/handler.js";
import { COPY } from "../src/copy.js";
import { checkName, checkSummary, checkUrl } from "../src/learn.js";
import { LEARN_NAME_MAX, LEARN_SUMMARY_MAX } from "../src/db.js";
import { makeDb, makeDeps, ENV, msg } from "./helpers.js";

const B = COPY.buttons, P = COPY.persona, M = COPY.msg;

let n = 0;
function addItem(db, o = {}) {
  n++;
  db.raw.prepare("INSERT INTO items (chat_id,message_id,src_key,url,original_url,title,one_liner,key_points,list_items,cautions,selected_tag,importance,platform,status,notion_page_id,created_at,raw_text,content_type) VALUES (42,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(500 + n, "M" + n, `https://x.y/${n}`, `https://x.y/${n}`, o.title ?? `免費課程清單${n}`, "一句話", "[]", "[]", "[]", "AI 新聞", "中", "IG", "已歸檔", `pg${n}-bbbb`, "2026-01-01T00:00:00Z", o.raw === undefined ? "課程目錄原文" : o.raw, o.type ?? "資源清單");
  const id = db.raw.prepare("SELECT id FROM items WHERE src_key=?").get("M" + n).id;
  db.raw.prepare("UPDATE items SET depth='短讀', depth_rubric=3 WHERE id=?").run(id);
  return id;
}
const cbq = (data, mid = 900) => ({ callback_query: { id: "c", from: { id: 42 }, data, message: { message_id: mid, chat: { id: 42 } } } });
function setup(courses = [{ name: "課程1", summary: "摘要1" }, { name: "課程2", summary: "摘要2" }]) {
  const db = makeDb(), d = makeDeps();
  d.answers = [];
  d.extractCourses = vi.fn(async () => courses);
  d.summarize = vi.fn(d.summarize);
  d.tg.answerCallback = async (_i, t) => d.answers.push(t);
  return { db, d, env: ENV(db) };
}
const rows = (s) => s.db.raw.prepare("SELECT * FROM learn_items ORDER BY id").all();
const press = (s, data, mid) => handleUpdate(cbq(data, mid), s.env, s.d);
const btns = (markup) => markup.inline_keyboard.flat();
const last = (s) => s.d.sent.at(-1);
const withData = (s, text, prefix) => btns(last(s).extra.reply_markup).find((b) => b.text === text && (!prefix || b.callback_data.startsWith(prefix)));
/** 回覆目前最新的那則提示（force_reply） */
const reply = (s, text, to = last(s).message_id) => handleUpdate(msg(text, { reply_to_message: { message_id: to, from: { is_bot: true } } }), s.env, s.d);
const drafts = (s) => s.db.raw.prepare("SELECT * FROM pending_inputs WHERE kind='learn_draft'").all();

/** 從 /learn 按「➕ 自己加」並回覆課名，回傳存好的課 */
async function addSelf(s, name) {
  await press(s, "lm:0");
  await reply(s, name);
  return rows(s).at(-1);
}
const seed = (s, name, o = {}) => {
  s.db.raw.prepare("INSERT INTO learn_items (chat_id,source_item_id,name,summary,url,status,created_at) VALUES (42,?,?,?,?,?,?)").run(o.src ?? null, name, o.summary ?? null, o.url ?? null, o.status ?? "待學", "2026-01-01T00:00:00Z");
  return s.db.raw.prepare("SELECT id FROM learn_items ORDER BY id DESC LIMIT 1").get().id;
};

describe("輸入檢查", () => {
  it("課名：必填、不能是連結、有長度上限；多餘空白收斂", () => {
    expect(checkName("  Python   入門 ").value).toBe("Python 入門");
    for (const bad of ["", "   \n ", "https://a.b/c", "看 www.a.b", "字".repeat(LEARN_NAME_MAX + 1)]) expect(checkName(bad).ok, bad).toBe(false);
    expect(checkName("字".repeat(LEARN_NAME_MAX)).ok).toBe(true);
  });
  it("摘要：最多 30 字（超過要求縮短，不默默截斷）", () => {
    expect(checkSummary("字".repeat(LEARN_SUMMARY_MAX)).ok).toBe(true);
    const r = checkSummary("字".repeat(LEARN_SUMMARY_MAX + 1));
    expect(r.ok).toBe(false);
    expect(r.why).toBe(M.learnSummaryTooLong(LEARN_SUMMARY_MAX, LEARN_SUMMARY_MAX + 1));
  });
  it("連結：只收 http／https 的完整網址", () => {
    for (const ok of ["https://a.b/c?x=1", "http://a.b"]) expect(checkUrl(ok).ok, ok).toBe(true);
    for (const bad of ["", "a.b/c", "ftp://a.b/c", "javascript:alert(1)", "https://a.b/c d", "https://", "mailto:a@b.c", "https://a.b/" + "x".repeat(600)]) expect(checkUrl(bad).ok, bad).toBe(false);
    expect(checkUrl("not a url").why).toBe(M.learnUrlBad);
  });
});

describe("手動新增：➕ 自己加（/learn）", () => {
  it("/learn 清單與空清單都有「➕ 自己加」", async () => {
    const s = setup();
    await handleUpdate(msg("/learn"), s.env, s.d);
    expect(last(s).text).toBe(P.learnEmpty);
    expect(btns(last(s).extra.reply_markup).map((b) => [b.text, b.callback_data])).toEqual([[B.learnAddSelf, "lm:0"]]);
    seed(s, "A");
    await handleUpdate(msg("/learn"), s.env, s.d);
    expect(btns(last(s).extra.reply_markup).at(-1)).toEqual({ text: B.learnAddSelf, callback_data: "lm:0" });
  });

  it("按下去請使用者回覆課名（force_reply）；回覆後存成待學、沒有來源文章", async () => {
    const s = setup();
    await press(s, "lm:0");
    expect(last(s).text).toBe(P.learnAskName);
    expect(last(s).extra.reply_markup.force_reply).toBe(true);
    expect(rows(s)).toHaveLength(0);
    await reply(s, "  Python   入門 ");
    const [r] = rows(s);
    expect(r).toMatchObject({ chat_id: 42, source_item_id: null, name: "Python 入門", summary: null, url: null, status: "待學", manual: 1 });
    expect(drafts(s)).toHaveLength(0);
    expect(last(s).text).toBe(P.learnManualSaved("Python 入門"));
    expect(btns(last(s).extra.reply_markup).map((b) => b.text)).toEqual([B.learnAddSummary, B.learnAddUrl, B.learnSeeAll]);
    expect(s.d.summarize).not.toHaveBeenCalled(); // 回覆的是課名，不是新收藏
  });

  it("課名必填：空白不收；連結、太長會再問一次，且不寫入", async () => {
    const s = setup();
    await press(s, "lm:0");
    const ask1 = last(s).message_id;
    await reply(s, "   ", ask1); // 純空白：Telegram 訊息本來就不會有，handler 也直接忽略
    expect(rows(s)).toHaveLength(0);
    for (const [bad, why] of [["https://a.b/c", M.learnNameHasUrl], ["字".repeat(LEARN_NAME_MAX + 1), M.learnNameTooLong(LEARN_NAME_MAX, LEARN_NAME_MAX + 1)]]) {
      await reply(s, bad);
      expect(last(s).text).toBe(why);
      expect(last(s).extra.reply_markup.force_reply).toBe(true);
      expect(rows(s)).toHaveLength(0);
    }
    await reply(s, "Rust 入門"); // 回覆最新那則提示就收下
    expect(rows(s).map((r) => r.name)).toEqual(["Rust 入門"]);
  });

  it("只有回覆提示訊息才算數：直接傳連結照常收藏，不被當成課名", async () => {
    const s = setup();
    await press(s, "lm:0");
    await handleUpdate(msg("https://example.com/post"), s.env, s.d);
    expect(rows(s)).toHaveLength(0);
    expect(s.d.summarize).toHaveBeenCalled();
    expect(drafts(s)).toHaveLength(1); // 提示還在等
  });

  it("已用掉的提示不能重複回覆", async () => {
    const s = setup();
    await press(s, "lm:0");
    const ask = last(s).message_id;
    await reply(s, "課 A");
    await reply(s, "課 B", ask);
    expect(rows(s).map((r) => r.name)).toEqual(["課 A"]);
  });

  it("存好後可再補摘要、連結（走編輯流程，按「儲存」才寫入）", async () => {
    const s = setup();
    const r = await addSelf(s, "Python 入門");
    await press(s, `le:${r.id}:0:s`, 910);
    expect(last(s).text).toBe(P.learnAskSummary);
    expect(rows(s)[0].summary).toBeNull();
    await reply(s, "從零開始學 Python");
    expect(rows(s)[0].summary).toBeNull(); // 還沒按儲存
    const panel = s.d.sent.at(-1); // 回覆後重送到最下面的新面板
    expect(panel.text).toContain("摘要：從零開始學 Python");
    expect(panel.message_id).not.toBe(910);
    const draftId = drafts(s)[0].id;
    await press(s, `lw:${draftId}`, panel.message_id);
    expect(rows(s)[0]).toMatchObject({ summary: "從零開始學 Python", url: null, name: "Python 入門" });
    await press(s, `le:${r.id}:0:u`, 911);
    await reply(s, "https://example.com/py");
    await press(s, `lw:${drafts(s)[0].id}`, s.d.sent.at(-1).message_id);
    expect(rows(s)[0]).toMatchObject({ summary: "從零開始學 Python", url: "https://example.com/py" });
  });
});

describe("手動新增：✏️ 補一門（挑課面板、拆課失敗提示）", () => {
  it("挑課面板有「✏️ 補一門」，存進來的課記著這篇來源文章", async () => {
    const s = setup();
    const src = addItem(s.db, { title: "免費課程大全" });
    await press(s, `lc:${src}`);
    expect(withData(s, B.learnAddOne, "lm:").callback_data).toBe(`lm:${src}`);
    await press(s, `lm:${src}`);
    expect(last(s).text).toBe(P.learnAskName);
    await reply(s, "我自己找到的課");
    expect(rows(s)).toHaveLength(1);
    expect(rows(s)[0]).toMatchObject({ source_item_id: src, name: "我自己找到的課", manual: 1 });
    // 詳情顯示來源文章
    await press(s, `lv:${rows(s)[0].id}:0`, 920);
    expect(s.d.calls.filter((c) => c.op === "edit").at(-1).text).toContain("來源：免費課程大全");
  });

  it("拆課失敗（沒內容、拆不出課）的提示帶「✏️ 補一門」，按下去存成這篇的課", async () => {
    const s = setup([]);
    const empty = addItem(s.db, { raw: null });
    await press(s, `lc:${empty}`);
    expect(last(s).text).toBe(P.learnNoCourses);
    expect(btns(last(s).extra.reply_markup).map((b) => [b.text, b.callback_data])).toEqual([[B.learnAddOne, `lm:${empty}`]]);
    const none = addItem(s.db);
    await press(s, `lc:${none}`);
    expect(btns(last(s).extra.reply_markup).map((b) => b.callback_data)).toEqual([`lm:${none}`]);
    await press(s, `lm:${none}`);
    await reply(s, "補的課");
    expect(rows(s).map((r) => [r.name, r.source_item_id])).toEqual([["補的課", none]]);
  });

  it("來源文章不存在：提示找不到、不開提示", async () => {
    const s = setup();
    await press(s, "lm:99999");
    expect(s.d.answers.at(-1)).toBe(M.notFoundThis);
    expect(s.d.sent).toHaveLength(0);
    expect(drafts(s)).toHaveLength(0);
  });
});

describe("手動新增：同名提示", () => {
  it("收藏庫已有同名（不分大小寫、含學完）：先問「還是存／取消」，取消不寫入", async () => {
    const s = setup();
    seed(s, "Python 入門", { status: "學完" });
    await press(s, "lm:0");
    await reply(s, "python 入門");
    expect(last(s).text).toBe(P.learnDupAsk("python 入門", "學完"));
    expect(btns(last(s).extra.reply_markup).map((b) => b.text)).toEqual([B.learnDupSave, B.cancel]);
    expect(rows(s)).toHaveLength(1);
    await press(s, btns(last(s).extra.reply_markup)[1].callback_data, last(s).message_id);
    expect(rows(s)).toHaveLength(1);
    expect(drafts(s)).toHaveLength(0);
    expect(s.d.calls.filter((c) => c.op === "edit").at(-1).text).toBe(P.learnManualCancelled);
  });

  it("按「還是存」：多存一筆（連點只存一次），原地換成確認卡", async () => {
    const s = setup();
    seed(s, "Python 入門");
    await press(s, "lm:0");
    await reply(s, "Python 入門");
    const dup = last(s);
    const save = btns(dup.extra.reply_markup)[0].callback_data;
    await Promise.all([press(s, save, dup.message_id), press(s, save, dup.message_id)]);
    expect(rows(s).map((r) => r.name)).toEqual(["Python 入門", "Python 入門"]);
    const e = s.d.calls.filter((c) => c.op === "edit" && c.message_id === dup.message_id).at(-1);
    expect(e.text).toBe(P.learnManualSaved("Python 入門"));
    expect(btns(e.reply_markup).map((b) => b.text)).toContain(B.learnAddSummary);
  });

  it("補一門：同一篇來源已有同名（AI 挑過的）也一樣先問，選「還是存」可並存", async () => {
    const s = setup();
    const src = addItem(s.db);
    await press(s, `lc:${src}`);
    await press(s, `lt:${src}:1:0`, 900); // 勾第 1 門
    await press(s, `lk:${src}:1`, 900);
    expect(rows(s).map((r) => r.name)).toEqual(["課程1"]);
    await press(s, `lm:${src}`);
    await reply(s, "課程1");
    expect(last(s).text).toBe(P.learnDupAsk("課程1", "待學"));
    await press(s, btns(last(s).extra.reply_markup)[0].callback_data, last(s).message_id);
    expect(rows(s).map((r) => [r.name, r.source_item_id, r.manual])).toEqual([["課程1", src, 0], ["課程1", src, 1]]);
  });

  it("AI 挑課存入維持原樣：同一篇同名（含手動補的）靜默略過", async () => {
    const s = setup();
    const src = addItem(s.db);
    await press(s, `lm:${src}`);
    await reply(s, "課程2"); // 手動先補了跟 AI 清單同名的課
    expect(rows(s)).toHaveLength(1);
    await press(s, `lc:${src}`);
    await press(s, `lt:${src}:3:0`, 900); // 勾 課程1、課程2
    const picker = s.d.sent.find((m) => m.text.includes("課程1") && m.text.includes("☐"));
    expect(picker).toBeTruthy();
    await press(s, `lk:${src}:3`, picker.message_id);
    expect(rows(s).map((r) => r.name)).toEqual(["課程2", "課程1"]); // 課程2 略過，只新增課程1
    expect(s.d.calls.filter((c) => c.op === "edit").at(-1).text).toBe(P.learnSaved(1, 1));
  });
});

describe("編輯：✏️ 編輯（名稱／摘要／連結分開改，儲存才寫入）", () => {
  const open = async (s, o = {}) => {
    const id = seed(s, o.name ?? "Python 入門", { summary: "舊摘要", url: "https://old.example/c", ...o });
    await press(s, `lv:${id}:0`, 930);
    await press(s, `le:${id}:0`, 930);
    return id;
  };
  const draftId = (s) => drafts(s)[0].id;
  // 目前聊天室最下面那張有按鈕的卡（面板、詳情）：不論是原地改的還是重送的新訊息
  const panel = (s) => {
    const c = s.d.calls.filter((x) => (x.op === "edit" || x.op === "send") && (x.reply_markup ?? x.extra?.reply_markup)?.inline_keyboard?.length).at(-1);
    return { message_id: c.message_id, text: c.text, reply_markup: c.reply_markup ?? c.extra.reply_markup };
  };
  const pm = (s) => panel(s).message_id;

  it("詳情有「✏️ 編輯」；顯示課程連結；狀態仍用開始學／學完了／移除", async () => {
    const s = setup();
    const id = seed(s, "Python 入門", { url: "https://example.com/py" });
    await press(s, `lv:${id}:0`, 930);
    const e = panel(s);
    expect(e.text).toContain(M.learnUrl("https://example.com/py"));
    expect(btns(e.reply_markup).map((b) => b.text)).toEqual(expect.arrayContaining([B.learnEdit, B.learnStart, B.learnFinish, B.learnRemove, B.learnBack]));
    expect(btns(e.reply_markup).find((b) => b.text === B.learnEdit).callback_data).toBe(`le:${id}:0`);
    // 沒有連結時不顯示連結列
    const id2 = seed(s, "沒連結");
    await press(s, `lv:${id2}:0`, 931);
    expect(s.d.calls.filter((c) => c.op === "edit").at(-1).text).not.toContain("課程連結");
  });

  it("編輯面板：原地換成面板，顯示目前值，有改名稱／摘要／連結與儲存、取消；沒有改狀態的鈕", async () => {
    const s = setup();
    await open(s);
    const e = panel(s);
    expect(e.text).toContain("名稱：Python 入門");
    expect(e.text).toContain("摘要：舊摘要");
    expect(e.text).toContain("連結：https://old.example/c");
    expect(btns(e.reply_markup).map((b) => b.text)).toEqual([B.learnEditName, B.learnEditSummary, B.learnEditUrl, B.learnClearSummary, B.learnClearUrl, B.save, B.cancel]);
  });

  it("改名稱：回覆前後資料庫都沒變，按「儲存」才寫入；名稱前後空白收斂、手動標記", async () => {
    const s = setup();
    const id = await open(s);
    await press(s, `lf:${draftId(s)}:n`, pm(s));
    expect(last(s).text).toBe(P.learnAskNewName);
    await reply(s, "  Python   進階 ");
    expect(rows(s)[0].name).toBe("Python 入門");
    expect(panel(s).text).toContain("名稱：Python 進階");
    await press(s, `lw:${draftId(s)}`, pm(s));
    expect(rows(s)[0]).toMatchObject({ id, name: "Python 進階", summary: "舊摘要", url: "https://old.example/c", status: "待學", manual: 1 });
    expect(drafts(s)).toHaveLength(0);
    const back = panel(s);
    expect(back.text).toContain("📚 Python 進階");
    expect(btns(back.reply_markup).map((b) => b.text)).toContain(B.learnEdit); // 換回詳情
    expect(s.d.answers.at(-1)).toBe(M.editSaved);
  });

  it("取消：丟掉暫存、資料庫不動、換回詳情", async () => {
    const s = setup();
    await open(s);
    await press(s, `lf:${draftId(s)}:s`, pm(s));
    await reply(s, "新的摘要");
    await press(s, `lf:${draftId(s)}:u`, pm(s));
    await reply(s, "https://new.example/c");
    await press(s, `lx:${draftId(s)}`, pm(s));
    expect(rows(s)[0]).toMatchObject({ name: "Python 入門", summary: "舊摘要", url: "https://old.example/c", manual: 0 });
    expect(drafts(s)).toHaveLength(0);
    expect(panel(s).text).toContain("舊摘要");
    expect(panel(s).text).not.toContain("新的摘要");
    // 取消後那張面板的儲存鈕失效
    await press(s, "lw:1", pm(s));
    expect(s.d.answers.at(-1)).toBe(M.learnDraftGone);
  });

  it("摘要超過 30 字：要求縮短、不改；URL 不合法：要求重填、不改", async () => {
    const s = setup();
    await open(s);
    await press(s, `lf:${draftId(s)}:s`, pm(s));
    await reply(s, "字".repeat(31));
    expect(last(s).text).toBe(M.learnSummaryTooLong(30, 31));
    await reply(s, "字".repeat(30)); // 回覆新的那則提示
    expect(panel(s).text).toContain(`摘要：${"字".repeat(30)}`);
    await press(s, `lf:${draftId(s)}:u`, pm(s));
    for (const bad of ["ftp://a.b/c", "coursera.org/x", "https://a.b/c d"]) {
      await reply(s, bad);
      expect(last(s).text).toBe(M.learnUrlBad);
    }
    await reply(s, "https://ok.example/c");
    expect(panel(s).text).toContain("連結：https://ok.example/c");
    expect(rows(s)[0]).toMatchObject({ summary: "舊摘要", url: "https://old.example/c" });
  });

  it("摘要與連結可以清掉（存成空）；名稱不行（沒有清除鈕、空名稱不收）", async () => {
    const s = setup();
    const id = await open(s);
    await press(s, `lz:${draftId(s)}:s`, pm(s));
    await press(s, `lz:${draftId(s)}:u`, pm(s));
    expect(btns(panel(s).reply_markup).map((b) => b.text)).not.toContain(B.learnClearSummary);
    expect(panel(s).text).toContain(`摘要：${M.learnNone}`);
    expect(rows(s)[0].summary).toBe("舊摘要"); // 還沒儲存
    await press(s, `lz:${draftId(s)}:n`, pm(s)); // 名稱不能清
    expect(panel(s).text).toContain("名稱：Python 入門");
    await press(s, `lf:${draftId(s)}:n`, pm(s));
    await reply(s, "https://a.b"); // 不是名稱
    expect(last(s).text).toBe(M.learnNameHasUrl);
    await press(s, `lw:${draftId(s)}`, pm(s));
    expect(rows(s)[0]).toMatchObject({ id, name: "Python 入門", summary: null, url: null });
    expect(s.d.calls.filter((c) => c.op === "edit").at(-1).text).not.toContain("課程連結");
  });

  it("沒改任何東西就儲存：提示沒有變更", async () => {
    const s = setup();
    await open(s);
    await press(s, `lw:${draftId(s)}`, pm(s));
    expect(s.d.answers.at(-1)).toBe(M.editNoChange);
    expect(rows(s)[0].manual).toBe(0);
  });
  it.each([
    { action: "未修改", summary: "舊摘要", feedback: M.editNoChange },
    { action: "缺少欄位修改紀錄", summary: "舊摘要", feedback: M.editNoChange },
    { action: "改摘要", summary: "新摘要", feedback: M.editSaved },
    { action: "清摘要", summary: null, feedback: M.editSaved },
  ])("舊面板$action後儲存，保留另一張面板新增的連結", async ({ action, summary, feedback }) => {
    const s = setup();
    const id = await open(s, { url: null });
    const old = draftId(s);
    let oldPanel = pm(s);
    if (action === "改摘要") {
      await press(s, `lf:${old}:s`, oldPanel);
      await reply(s, summary);
      oldPanel = pm(s);
    } else if (action === "清摘要") {
      await press(s, `lz:${old}:s`, oldPanel);
    } else if (action === "缺少欄位修改紀錄") {
      const draft = JSON.parse(drafts(s)[0].content);
      delete draft.dirtyFields;
      s.db.raw.prepare("UPDATE pending_inputs SET content=? WHERE id=?").run(JSON.stringify(draft), old);
    }

    await press(s, `le:${id}:0:u`, 931);
    const newer = drafts(s).find((draft) => draft.id !== old).id;
    const url = "https://new.example/course";
    await reply(s, url);
    await press(s, `lw:${newer}`, pm(s));
    expect(rows(s)[0].url).toBe(url);
    await press(s, `lw:${old}`, oldPanel);

    expect(rows(s)[0]).toMatchObject({ id, summary, url });
    expect(s.d.answers.at(-1)).toBe(feedback);
    expect(panel(s).text).toContain(M.learnUrl(url));
  });

  it("已學完或移除的課：不能編輯；編輯途中被移除，儲存提示不在了", async () => {
    const s = setup();
    const id = await open(s);
    s.db.raw.prepare("DELETE FROM learn_items WHERE id=?").run(id);
    await press(s, `lf:${draftId(s)}:n`, pm(s));
    await reply(s, "新名稱");
    await press(s, `lw:${draftId(s)}`, pm(s));
    expect(s.d.answers.at(-1)).toBe(M.learnGone);
    expect(rows(s)).toHaveLength(0);
    const done = seed(s, "學完的", { status: "學完" });
    await press(s, `le:${done}:0`, 931);
    expect(s.d.answers.at(-1)).toBe(M.learnGone);
  });

  it("改成跟 AI 挑課同篇同名也不會撞唯一限制（改過的課視為手動）", async () => {
    const s = setup();
    const src = addItem(s.db);
    await press(s, `lc:${src}`);
    await press(s, `lt:${src}:3:0`, 900);
    const picker = s.d.sent.find((m) => m.text.includes("☐"));
    await press(s, `lk:${src}:3`, picker.message_id);
    const [a, b] = rows(s);
    await press(s, `le:${b.id}:0`, 940);
    await press(s, `lf:${draftId(s)}:n`, 940);
    await reply(s, a.name);
    await press(s, `lw:${draftId(s)}`, 940);
    expect(rows(s).map((r) => r.name)).toEqual([a.name, a.name]);
  });
});

describe("編輯回覆後有回應（手機回報：輸入連結後面板默默改、以為沒成功）", () => {
  const start = async (s) => {
    const id = seed(s, "Python 入門", { summary: "舊摘要" });
    await press(s, `lv:${id}:0`, 930);
    await press(s, `le:${id}:0`, 930);
    return id;
  };
  const chatNow = (s) => s.d.sent.map((m) => m.text);

  it("回覆連結：先回一句「連結記下了」，面板重送到最下面，舊面板刪掉", async () => {
    const s = setup();
    await start(s);
    await press(s, `lf:${drafts(s)[0].id}:u`, 930);
    const before = s.d.calls.length;
    await reply(s, "https://example.com/py");
    const calls = s.d.calls.slice(before);
    expect(calls.map((c) => c.op)).toEqual(["send", "send", "delete"]);
    expect(calls[0].text).toBe(P.learnFieldGot("連結"));
    expect(calls[1].text).toContain("連結：https://example.com/py");
    expect(btns(calls[1].extra.reply_markup).map((b) => b.text)).toContain(B.save);
    expect(calls[2].message_id).toBe(930); // 舊面板刪掉
    expect(s.d.sent.at(-1).text).toBe(calls[1].text); // 最下面就是新面板
    expect(rows(s)[0].url).toBeNull(); // 仍然沒存
    // 新面板的儲存鈕有效，且是在新面板上換回詳情
    await press(s, `lw:${drafts(s)[0].id}`, calls[1].message_id);
    expect(rows(s)[0].url).toBe("https://example.com/py");
  });

  it("名稱、摘要同樣：每次回覆都有一句確認＋新面板，面板上只留最新一張", async () => {
    const s = setup();
    await start(s);
    for (const [f, label, v, shown] of [["n", "名稱", "Python 進階", "名稱：Python 進階"], ["s", "摘要", "新摘要", "摘要：新摘要"], ["u", "連結", "https://a.b/c", "連結：https://a.b/c"]]) {
      await press(s, `lf:${drafts(s)[0].id}:${f}`, s.d.sent.at(-1)?.message_id ?? 930);
      await reply(s, v);
      const [conf, panel] = s.d.sent.slice(-2);
      expect(conf.text).toBe(P.learnFieldGot(label));
      expect(panel.text).toContain(shown);
    }
    expect(chatNow(s).filter((t) => t.startsWith(M.learnEditHead)).length).toBe(1); // 舊面板都清掉了
    expect(rows(s)[0]).toMatchObject({ name: "Python 入門", summary: "舊摘要", url: null });
  });

  it("刪不掉舊面板（太舊、已被刪）就改成「已移到下方」並收掉按鈕", async () => {
    const s = setup();
    await start(s);
    s.d.tg.deleteMessage = async () => { throw new Error("cannot delete"); };
    await press(s, `lf:${drafts(s)[0].id}:s`, 930);
    await reply(s, "新摘要");
    const e = s.d.calls.filter((c) => c.op === "edit" && c.message_id === 930).at(-1);
    expect(e.text).toBe(M.moved);
    expect(e.reply_markup.inline_keyboard).toEqual([]);
  });

  it("＋連結（存好卡）→ 回覆連結：有確認、新面板，存好卡不再留著按鈕", async () => {
    const s = setup();
    await press(s, "lm:0");
    await reply(s, "Rust 入門");
    const card = s.d.sent.at(-1);
    await press(s, `le:${rows(s)[0].id}:0:u`, card.message_id);
    await reply(s, "https://example.com/rust");
    expect(s.d.sent.at(-2).text).toBe(P.learnFieldGot("連結"));
    expect(s.d.sent.at(-1).text).toContain("連結：https://example.com/rust");
    expect(s.d.sent.some((m) => m.message_id === card.message_id)).toBe(false);
  });

  it("驗證失敗仍是再問一次（有回應）；輸入狀態外貼連結照常當新收藏（既有行為）", async () => {
    const s = setup();
    await start(s);
    await press(s, `lf:${drafts(s)[0].id}:u`, 930);
    await reply(s, "coursera.org/x");
    expect(s.d.sent.at(-1).text).toBe(M.learnUrlBad);
    // 這個提示被消耗之後再貼連結（沒有回覆提示）→ 進一般收藏流程
    await reply(s, "https://example.com/py");
    await handleUpdate(msg("https://example.com/again"), s.env, s.d);
    expect(s.d.summarize).toHaveBeenCalledTimes(1);
    expect(rows(s)[0].url).toBeNull();
  });
});

describe("文案與指令", () => {
  it("/help 與選單：/learn 說明提到自己加與編輯，不提 Notion", () => {
    expect(COPY.commands.find((c) => c.command === "learn").help).toMatch(/自己加/);
    expect(HELP).not.toContain("Notion");
    expect(COPY.msg.helpTips).not.toContain("Notion");
  });
  it("流程送出的每則訊息：括號動作最多 1 個、只在句首句尾；callback_data 不超過 64 bytes", async () => {
    const s = setup();
    const ok = (t) => { const m = [...t.matchAll(/（([^（）]{2,6})）/g)]; return m.length <= 1 && m.every((a) => a.index === 0 || a.index + a[0].length === t.length); };
    seed(s, "重複課");
    await press(s, "lm:0");
    await reply(s, "重複課");
    await press(s, btns(last(s).extra.reply_markup)[1].callback_data, last(s).message_id);
    const id = seed(s, "A", { summary: "s", url: "https://a.b" });
    await press(s, `le:${id}:0`, 950);
    for (const c of s.d.calls.filter((c) => c.op === "send" || c.op === "edit")) {
      expect(ok(c.text), c.text).toBe(true);
      const mk = c.extra?.reply_markup ?? c.reply_markup;
      for (const b of mk?.inline_keyboard?.flat() ?? []) expect(new TextEncoder().encode(b.callback_data).length).toBeLessThanOrEqual(64);
    }
  });
});
