import { describe, it, expect, vi, afterEach } from "vitest";
import { handleUpdate } from "../src/handler.js";
import { fetchPage } from "../src/fetcher.js";
import { makeDb, makeDeps, ENV, msg, R, spyEdit } from "./helpers.js";
import { GeminiError } from "../src/gemini.js";

const cb = (data, mid = 101) => ({ callback_query: { id: "c", from: { id: 42 }, data, message: { message_id: mid, chat: { id: 42 } } } });
const rows = (db) => db.raw.prepare("SELECT * FROM items ORDER BY id").all();
const send = (db, d, u) => handleUpdate(u, ENV(db), d);
const htmlResponse = (html) => new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
afterEach(() => vi.unstubAllGlobals());

describe("連結收藏", () => {
  it("忽略非授權使用者（不回覆）", async () => {
    const db = makeDb(), d = makeDeps();
    await send(db, d, { message: { message_id: 1, from: { id: 7 }, chat: { id: 7 }, text: "hi" } });
    expect(d.sent).toHaveLength(0);
    expect(rows(db)).toHaveLength(0);
  });

  it("單連結：標題／平台入庫、回覆只含標題＋one_liner＋前 3 重點、按鈕齊全", async () => {
    const db = makeDb(), d = makeDeps();
    await send(db, d, msg("看這個 https://www.threads.com/share/abc?igsh=1"));
    const it = rows(db)[0];
    expect(it).toMatchObject({ status: "待確認", platform: "Threads", title: "主題：結論", one_liner: "一句話", url_norm: "https://threads.com/share/abc" });
    const t = d.sent[0].text;
    expect(t).toContain("主題：結論");
    expect(t).toContain("• p3");
    expect(t).not.toContain("p4");
    expect(t.length).toBeLessThanOrEqual(4096);
    const kb = d.sent[0].extra.reply_markup.inline_keyboard;
    expect(kb[0].map((b) => b.text)).toEqual(["✅ AI 新聞", "其他"]); // 標籤預選 LLM 的第一個候選
    expect(kb[2].map((b) => b.text)).toEqual(["重要度 高", "✅ 重要度 中", "重要度 低"]);
    expect(kb[3].map((b) => b.text)).toEqual(["✅ ⚡短讀", "⏱中讀", "📖長讀"]);
    expect(kb[4].map((b) => b.text)).toEqual(["✅ 收下"]);
    expect(kb[5].map((b) => b.text)).toEqual(["🗑 不收藏"]);
    expect(t).toContain("⏱ 約 1 分鐘・⚡短讀｜重要度：中 (理由)");
  });

  it("連結旁的文字作為參考內容給 Gemini；作者署名留在確認卡的標題下方", async () => {
    const db = makeDb(), summarize = vi.fn(async () => R());
    const d = makeDeps({ summarize, fetchPage: async () => ({ ok: true, title: "某人 (@x) on Threads", description: "內文" }) });
    await send(db, d, msg("標題文字 https://www.threads.com/share/abc"));
    const text = summarize.mock.calls[0][1];
    expect(text).toContain("標題文字");
    expect(text).toContain("內文");
    expect(text).not.toContain("@x");
    expect(rows(db)[0]).toMatchObject({ title: "主題：結論", author: "某人 (@x)" });
    expect(d.sent[0].text).toContain("📌 主題：結論\n作者／帳號：某人 (@x)");
    await send(db, d, cb("pc:1"));
    expect(d.sent.at(-1).text).toContain("📌 主題：結論\n作者／帳號：某人 (@x)");
  });

  it("公開長文擷取前 5000 字正文，略過 HTML、導覽與 og 簡介，再用正文估時", async () => {
    const body = "正文 & 測試".padEnd(5000, "字");
    vi.stubGlobal("fetch", vi.fn(async () => htmlResponse(`<!doctype html><html>
      <head><meta property="og:description" content="簡短簡介"><style>不要擷取樣式</style></head>
      <body><nav>不要擷取導覽</nav><main><article><script>不要擷取腳本</script>
      <p>${body.replace("&", "&amp;")}超出字數上限</p></article></main></body></html>`)));
    const db = makeDb(), summarize = vi.fn(async () => R());
    const d = makeDeps({ fetchPage, summarize });
    await send(db, d, msg("https://example.com/long-post"));
    const text = summarize.mock.calls[0][1];
    expect(text).toBe(`僅抓到網頁正文節錄，非全文\n${body}`);
    expect(rows(db)[0]).toMatchObject({ raw_text: text, depth: "中讀", est_minutes: 12, is_truncated: 1 });
  });

  it("只有 og 簡介時標記來源，Gemini 省略時長時初次摘要與重試都維持中讀", async () => {
    const fetch = vi.fn(async () => htmlResponse(`<html><head><title>文章標題</title>
      <meta property="og:description" content="這是一段文章簡介。"></head>
      <body><main><h1>文章標題</h1><script>只有程式碼</script><p>&nbsp;</p></main></body></html>`));
    vi.stubGlobal("fetch", fetch);
    const db = makeDb(), summarize = vi.fn(async () => R());
    summarize.mockRejectedValueOnce(new GeminiError("http", 503));
    const d = makeDeps({ fetchPage, summarize });
    await send(db, d, msg("https://example.com/description-only"));
    const text = "僅抓到網頁簡介，非全文\n標題：文章標題\n這是一段文章簡介。";
    expect(summarize.mock.calls[0][1]).toBe(text);
    expect(rows(db)[0]).toMatchObject({ status: "未摘要", raw_text: text });
    await send(db, d, cb("rs:1"));
    expect(summarize.mock.calls[1][1]).toBe(text);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(rows(db)[0]).toMatchObject({ status: "待確認", depth: "中讀", est_minutes: 10 });
  });

  it("截斷警示由程式加在最前面；needsScreenshot 用新提示文案", async () => {
    const db = makeDb();
    const d = makeDeps({ summarize: async () => R({ is_truncated: true, needsScreenshot: true, reason: "r" }) });
    await send(db, d, msg("https://example.com/a"));
    expect(d.sent[0].text.split("\n").slice(0, 5).join("\n")).toContain("⚠️ 原文被截斷，可能不完整");
    expect(d.sent[0].text).toContain("請優先貼上原文文字");
  });

  it("一則訊息最多 3 個連結，各一筆，超過提示分開傳", async () => {
    const db = makeDb(), summarize = vi.fn(async () => R());
    const d = makeDeps({ summarize });
    await send(db, d, msg("https://a.com/1 https://a.com/2 https://a.com/3 https://a.com/4"));
    expect(rows(db)).toHaveLength(3);
    expect(summarize).toHaveBeenCalledTimes(3);
    expect(d.sent[0].text).toContain("最多處理 3 個");
  });

  it("重複連結（去追蹤參數後相同）：回已收藏過＋狀態，不呼叫 Gemini", async () => {
    const db = makeDb(), summarize = vi.fn(async () => R());
    const d = makeDeps({ summarize });
    await send(db, d, msg("https://www.instagram.com/reel/AbC/"));
    await send(db, d, msg("https://instagram.com/reel/AbC?igsh=zzz&utm_source=a"));
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(rows(db)).toHaveLength(1);
    expect(d.sent.at(-1).text).toContain("已經收藏過了");
    expect(d.sent.at(-1).text).toContain("待確認");
  });

  it("Gemini 503：存為未摘要並以白話回覆；之後重傳同連結會重新處理", async () => {
    const db = makeDb();
    const d = makeDeps({ summarize: async () => { throw new GeminiError("http", 503); } });
    await send(db, d, msg("https://example.com/x"));
    expect(rows(db)[0].status).toBe("未摘要");
    expect(d.sent[0].text).toContain("卡住了");
    const d2 = makeDeps();
    await send(db, d2, msg("https://example.com/x"));
    expect(rows(db)).toHaveLength(1);
    expect(rows(db)[0].status).toBe("待確認");
  });

  it("抓取失敗且無其他文字：未摘要、不呼叫 Gemini", async () => {
    const db = makeDb(), summarize = vi.fn();
    const d = makeDeps({ fetchPage: async () => ({ ok: false, reason: "對方網站回應 403" }), summarize });
    await send(db, d, msg("https://example.com/x"));
    expect(summarize).not.toHaveBeenCalled();
    expect(rows(db)[0].status).toBe("未摘要");
    expect(d.sent[0].text).toContain("403");
  });
  it("重傳未摘要的連結再次抓取失敗，保留上次抓到的原文", async () => {
    const db = makeDb(), url = "https://example.com/x";
    const d = makeDeps({ summarize: async () => { throw new GeminiError("http", 503); } });
    await send(db, d, msg(url));
    const { raw_text } = rows(db)[0];
    expect(raw_text).toContain("內文");
    d.fetchPage = async () => ({ ok: false, reason: "對方網站回應 403" });
    await send(db, d, msg(url));
    expect(rows(db)).toHaveLength(1);
    expect(rows(db)[0]).toMatchObject({ status: "未摘要", raw_text });
  });
});

describe("純文字與指令", () => {
  it("純文字閒聊：固定提示，不呼叫 Gemini、不建項目", async () => {
    const db = makeDb(), summarize = vi.fn();
    const d = makeDeps({ summarize });
    await send(db, d, msg("今天好累"));
    expect(summarize).not.toHaveBeenCalled();
    expect(d.sent[0].text).toContain("我只收藏連結喔");
    expect(rows(db)).toHaveLength(0);
  });
  it("/start /help", async () => {
    const db = makeDb(), d = makeDeps();
    await send(db, d, msg("/start"));
    await send(db, d, msg("/help"));
    expect(d.sent[0].text).toContain("囤囤鼠");
    expect(d.sent[1].text).toContain("/pending");
    expect(d.sent[1].text).toContain("聊天室用 Telegram 搜尋");
  });
  it("/pending 列待確認（最多 5 筆，其餘註明還有 N 筆）", async () => {
    const db = makeDb(), d = makeDeps();
    for (let i = 0; i < 7; i++) await send(db, d, msg(`https://a.com/${i}`));
    d.sent.length = 0;
    await send(db, d, msg("/pending"));
    expect(d.sent[0].text.split("\n").filter((l) => /^\d+\./.test(l))).toHaveLength(5);
    expect(d.sent[0].text).toContain("還有 2 筆，處理後再查看");
    expect(d.sent[0].extra.reply_markup.inline_keyboard).toHaveLength(5);
    const e = makeDeps();
    await send(makeDb(), e, msg("/pending"));
    expect(e.sent[0].text).toContain("沒有待確認");
  });
});

describe("/save 與補內容", () => {
  const failedUrl = "https://www.threads.com/@yuan/post/abc";
  const screenshot = [{ file_id: "screenshot", width: 1280, height: 960 }];
  async function failedCapture() {
    const db = makeDb();
    const summarize = vi.fn(async () => R());
    const fetchPage = vi.fn(async () => ({ ok: false, reason: "對方網站回應 403" }));
    const d = makeDeps({ summarize, fetchPage });
    await send(db, d, msg(failedUrl));
    expect(d.sent[0].text).toContain("「回覆」這則訊息貼上原文或傳截圖");
    const item = rows(db)[0];
    expect(item.status).toBe("未摘要");
    expect(summarize).not.toHaveBeenCalled();
    return { db, d, summarize, fetchPage, item };
  }

  it.each([false, true])("回覆抓取失敗卡，連正文中的連結一併補進原紀錄（已重試：%s）", async (retried) => {
    const { db, d, summarize, fetchPage, item } = await failedCapture();
    if (retried) await send(db, d, cb(`rs:${item.id}`));
    const card = d.sent.at(-1);
    expect(card.text).toContain("「回覆」這則訊息");
    const text = "這是原文，引用了 https://example.com/source";
    await send(db, d, msg(text, { reply_to_message: { message_id: card.message_id, from: { is_bot: true } } }));
    expect(summarize).toHaveBeenCalledExactlyOnceWith(expect.anything(), `補充內容：\n${text}`, null);
    expect(fetchPage).toHaveBeenCalledTimes(retried ? 2 : 1);
    expect(rows(db)).toHaveLength(1);
    expect(rows(db)[0]).toMatchObject({ id: item.id, url: failedUrl, platform: "Threads", status: "待確認", author: "@yuan" });
    expect(d.sent.at(-1).text).toContain(failedUrl);
    expect(d.sent.at(-1).text).toContain("作者／帳號：@yuan");
  });

  it.each([true, false])("截圖可補進未摘要紀錄（直接回覆：%s）", async (reply) => {
    const { db, d, summarize, item } = await failedCapture();
    await send(db, d, msg(undefined, {
      photo: screenshot,
      ...(reply ? { reply_to_message: { message_id: item.bot_message_id, from: { is_bot: true } } } : {}),
    }));
    if (!reply) {
      const menu = d.sent.at(-1);
      expect(menu.text).toContain("［未摘要］");
      await send(db, d, cb(menu.extra.reply_markup.inline_keyboard[0][0].callback_data, menu.message_id));
    }
    expect(summarize).toHaveBeenCalledExactlyOnceWith(expect.anything(), "", { base64: "AAAA", mimeType: "image/jpeg" });
    expect(rows(db)).toHaveLength(1);
    expect(rows(db)[0]).toMatchObject({ id: item.id, url: failedUrl, platform: "Threads", status: "待確認" });
  });

  it("/save 選單可選未摘要項目，合併既有原文並保留原連結", async () => {
    const { db, d, summarize, fetchPage, item } = await failedCapture();
    db.raw.prepare("UPDATE items SET raw_text=? WHERE id=?").run("原有段落", item.id);
    await send(db, d, msg("/save 漏掉的段落"));
    const menu = d.sent.at(-1);
    expect(menu.text).toContain("［未摘要］");
    expect(menu.text).toContain(failedUrl);
    await send(db, d, cb(menu.extra.reply_markup.inline_keyboard[0][0].callback_data, menu.message_id));
    expect(summarize).toHaveBeenCalledExactlyOnceWith(expect.anything(), "原有段落\n\n補充內容：\n漏掉的段落", null);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(rows(db)).toHaveLength(1);
    expect(rows(db)[0]).toMatchObject({ id: item.id, url: failedUrl, platform: "Threads", status: "待確認" });
  });

  async function setup(over = {}) {
    const db = makeDb(), sum = vi.fn().mockResolvedValueOnce(R({ title: "舊標題", is_truncated: true, needsScreenshot: true })).mockResolvedValue(R({ title: "新標題" }));
    const d = makeDeps({ summarize: sum, ...over });
    await send(db, d, msg("https://example.com/a"));
    return { db, d, sum };
  }
  it("/save 顯示選單：待補項目＋存成新收藏＋取消；不呼叫 Gemini", async () => {
    const { db, d, sum } = await setup();
    await send(db, d, msg("/save 原文很長"));
    expect(sum).toHaveBeenCalledTimes(1);
    const kb = d.sent.at(-1).extra.reply_markup.inline_keyboard.flat();
    expect(kb.map((b) => b.text)).toEqual(["舊標題", "存成新收藏", "取消"]);
    expect(kb.every((b) => b.callback_data.length <= 64)).toBe(true);
    expect(db.raw.prepare("SELECT COUNT(*) c FROM pending_inputs").get().c).toBe(1);
  });
  it("選項目→補內容重算、舊按鈕失效、待指派被清掉", async () => {
    const { db, d, sum } = await setup();
    await send(db, d, msg("/save 原文很長"));
    const edit = vi.fn(async () => ({})); spyEdit(d, edit);
    await send(db, d, cb("s:1:1", 200));
    expect(sum).toHaveBeenCalledTimes(2);
    expect(sum.mock.calls[1][1]).toContain("原文很長");
    expect(rows(db)[0]).toMatchObject({ title: "新標題", is_truncated: 0 });
    expect(edit).toHaveBeenCalled(); // 舊訊息按鈕被清除
    expect(db.raw.prepare("SELECT COUNT(*) c FROM pending_inputs").get().c).toBe(0);
  });
  it("舊訊息按鈕按下去提示已更新，不歸檔", async () => {
    const { db, d } = await setup();
    await send(db, d, msg("/save x")); await send(db, d, cb("s:1:1", 200));
    const answer = vi.fn(async () => ({})); d.tg.answerCallback = answer;
    const archive = vi.fn(); d.archive = archive;
    await send(db, d, cb("p:1:高", 101)); // 舊訊息 id
    expect(answer.mock.calls[0][1]).toContain("已更新");
    expect(archive).not.toHaveBeenCalled();
  });
  it("回覆 Bot 的收藏訊息貼文字：直接綁定，不出選單", async () => {
    const { db, d, sum } = await setup();
    const botMid = rows(db)[0].bot_message_id;
    await send(db, d, msg("補的原文", { reply_to_message: { message_id: botMid, from: { is_bot: true } } }));
    expect(sum).toHaveBeenCalledTimes(2);
    expect(sum.mock.calls[1][1]).toContain("補的原文");
    expect(d.sent.some((s) => s.text.includes("這段內容要放到哪一則？"))).toBe(false);
  });
  it("回覆確認卡的原文含報名連結：整段補進原收藏", async () => {
    const fetchPage = vi.fn(async () => ({ ok: true, body: "原始內文" }));
    const { db, d, sum } = await setup({ fetchPage });
    const original = rows(db)[0];
    const text = "課程全文，報名請看 https://example.com/register";
    await send(db, d, msg(text, { reply_to_message: { message_id: original.bot_message_id, from: { is_bot: true } } }));

    expect(rows(db)).toEqual([expect.objectContaining({
      id: original.id, url: original.url, raw_text: `原始內文\n\n補充內容：\n${text}`, title: "新標題",
    })]);
    expect(rows(db)[0].bot_message_id).not.toBe(original.bot_message_id);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(sum.mock.calls.map(([, content]) => content)).toEqual(["原始內文", rows(db)[0].raw_text]);
  });
  it("單獨照片→選單；回覆收藏訊息的照片→直接綁定並下載圖檔給 Gemini", async () => {
    const { db, d, sum } = await setup();
    const photo = [{ file_id: "s", width: 90, height: 90 }, { file_id: "l", width: 1280, height: 960 }, { file_id: "xl", width: 2560, height: 1920 }];
    const dl = vi.fn(async () => ({ base64: "AA", mimeType: "image/jpeg" })); d.tg.downloadPhoto = dl;
    await send(db, d, msg(undefined, { photo }));
    expect(d.sent.at(-1).text).toContain("這段內容要放到哪一則？");
    const botMid = rows(db)[0].bot_message_id;
    await send(db, d, msg(undefined, { photo, reply_to_message: { message_id: botMid, from: { is_bot: true } } }));
    expect(dl).toHaveBeenCalledWith("l"); // ≤1280px 的最大版本
    expect(sum.mock.calls[1][2]).toEqual({ base64: "AA", mimeType: "image/jpeg" });
  });
  it("已歸檔的項目不能補內容", async () => {
    const { db, d, sum } = await setup();
    db.raw.prepare("UPDATE items SET status='已歸檔'").run();
    const botMid = rows(db)[0].bot_message_id;
    await send(db, d, msg("補", { reply_to_message: { message_id: botMid, from: { is_bot: true } } }));
    expect(sum).toHaveBeenCalledTimes(1);
    expect(d.sent.at(-1).text).toContain("已經歸檔");
  });
  it.each([
    { page: { ok: true, body: "網頁內文" }, content: "網頁內文\n截圖說明" },
    { page: { ok: false, reason: "HTTP 403" }, content: "" },
  ])("截圖加單一網址存成新收藏時，一次摘要帶入圖片（抓取成功：$page.ok）", async ({ page, content }) => {
    const db = makeDb(), summarize = vi.fn(async () => R()), fetchPage = vi.fn(async () => page);
    const d = makeDeps({ summarize, fetchPage });
    const image = { base64: "AA", mimeType: "image/jpeg" };
    d.tg.downloadPhoto = vi.fn(async () => image);
    const url = "https://example.com/course";
    const photo = [{ file_id: "screenshot", width: 1280, height: 960 }];
    const caption = page.ok ? `截圖說明 ${url}` : url;
    await send(db, d, msg(undefined, { photo, caption }));
    const save = d.sent.at(-1).extra.reply_markup.inline_keyboard.flat().find((b) => b.text === "存成新收藏");
    await send(db, d, cb(save.callback_data, d.sent.at(-1).message_id));

    expect(fetchPage.mock.calls).toEqual([[url]]);
    expect(d.tg.downloadPhoto.mock.calls).toEqual([["screenshot"]]);
    expect(summarize.mock.calls).toEqual([[expect.objectContaining({ DB: db }), content, image]]);
    expect(rows(db)).toEqual([expect.objectContaining({ url, raw_text: content, status: "待確認" })]);
  });
  it("存成新收藏：純文字→平台其他、連結空；含連結→照連結處理；取消→清除", async () => {
    const { db, d } = await setup();
    await send(db, d, msg("/save 一段純文字")); await send(db, d, cb("sn:1", 300));
    const n = rows(db).at(-1);
    expect(n).toMatchObject({ platform: "其他", url: null, status: "待確認" });
    await send(db, d, msg("/save 看 https://example.com/zz")); await send(db, d, cb("sn:2", 301));
    expect(rows(db).at(-1).url).toBe("https://example.com/zz");
    await send(db, d, msg("/save 取消我")); await send(db, d, cb("sc:3", 302));
    expect(db.raw.prepare("SELECT COUNT(*) c FROM pending_inputs").get().c).toBe(0);
  });
  it("失效選單提示", async () => {
    const db = makeDb(), d = makeDeps(), answer = vi.fn(async () => ({})); d.tg.answerCallback = answer;
    await send(db, d, cb("s:99:1"));
    expect(answer.mock.calls[0][1]).toContain("失效");
  });
});

describe("確認與歸檔", () => {
  it("標籤、重要度、時長都預選；點選只暫存不歸檔；按「✅ 收下」才寫 Notion，已歸檔後不重複", async () => {
    const db = makeDb(), archive = vi.fn(async () => "pg"), d = makeDeps({ archive });
    await send(db, d, msg("https://example.com/a"));
    const mid = rows(db)[0].bot_message_id;
    expect(rows(db)[0]).toMatchObject({ selected_tag: "AI 新聞", importance: "中", importance_reason: "理由", content_type: "新聞資訊", depth: "短讀", depth_rubric: 3 });
    await send(db, d, cb("t:1:4", mid));
    await send(db, d, cb("p:1:高", mid));
    expect(archive).not.toHaveBeenCalled();
    expect(rows(db)[0]).toMatchObject({ status: "待確認", selected_tag: "其他", importance: "高", importance_reason: null });
    await send(db, d, cb("ok:1", mid));
    expect(archive).toHaveBeenCalledTimes(1);
    expect(rows(db)[0]).toMatchObject({ status: "已歸檔", notion_page_id: "pg", selected_tag: "其他", importance: "高" });
    await send(db, d, cb("ok:1", mid));
    await send(db, d, cb("p:1:低", mid));
    expect(archive).toHaveBeenCalledTimes(1);
  });
  it("直接按「收下」：用預選值歸檔，不需要先點任何選項", async () => {
    const db = makeDb(), archive = vi.fn(async () => "pg"), d = makeDeps({ archive });
    await send(db, d, msg("https://example.com/a"));
    await send(db, d, cb("ok:1", rows(db)[0].bot_message_id));
    expect(archive).toHaveBeenCalledTimes(1);
    expect(rows(db)[0]).toMatchObject({ status: "已歸檔", selected_tag: "AI 新聞", importance: "中", depth: "短讀" });
    expect(d.sent.at(-1).text).toContain("重要度：中");
    expect(d.sent.at(-1).text).toContain("約 1 分鐘");
  });
  it("連點兩下「收下」只歸檔一次", async () => {
    const db = makeDb(); let n = 0;
    const archive = vi.fn(async () => { await new Promise((r) => setTimeout(r, 5)); return `pg${++n}`; }), d = makeDeps({ archive });
    await send(db, d, msg("https://example.com/a"));
    const mid = rows(db)[0].bot_message_id;
    await Promise.all([send(db, d, cb("ok:1", mid)), send(db, d, cb("ok:1", mid))]);
    expect(archive).toHaveBeenCalledTimes(1);
  });
  it("確認卡：改重要度會重畫內文那一行（拿掉 LLM 的理由）、記 edited；改時長記 depth_changed、分鐘改為該級中位數", async () => {
    const db = makeDb(), d = makeDeps();
    await send(db, d, msg("https://example.com/a"));
    const mid = rows(db)[0].bot_message_id;
    const edits = []; spyEdit(d, async (c, m, t, kb) => edits.push({ t, kb }));
    const text = d.sent[0].text;
    const card = (t) => ({ callback_query: { id: "c", from: { id: 42 }, data: t, message: { message_id: mid, chat: { id: 42 }, text } } });
    await send(db, d, card("p:1:高"));
    expect(edits.at(-1).t).toContain("重要度：高");
    expect(edits.at(-1).t).not.toContain("理由");
    expect(edits.at(-1).t.split("\n")[0]).toBe(text.split("\n")[0]); // 人設開場等其他內容不動
    expect(edits.at(-1).kb.inline_keyboard.flat().find((b) => b.callback_data === "p:1:高").text).toBe("✅ 重要度 高");
    await send(db, d, card("dp:1:l"));
    expect(rows(db)[0]).toMatchObject({ depth: "長讀", est_minutes: 30 });
    expect(edits.at(-1).t).toContain("約 30 分鐘・📖長讀");
    expect(db.raw.prepare("SELECT type FROM events WHERE type IN ('edited','depth_changed') ORDER BY id").all().map((e) => e.type)).toEqual(["edited", "depth_changed"]);
  });
  it("收下前標籤或重要度是空的（上線前的舊待確認）：提示先選好，不歸檔", async () => {
    const db = makeDb(), archive = vi.fn(), d = makeDeps({ archive }); d.answers = []; d.tg.answerCallback = async (_i, t) => d.answers.push(t);
    db.raw.prepare("INSERT INTO items (chat_id,message_id,src_key,summary,candidate_tags,status,bot_message_id,created_at) VALUES (42,5,'42:5:0','舊摘要','[\"其他\",\"AI 新聞\"]','待確認',500,'2026-01-01T00:00:00Z')").run();
    await send(db, d, cb("ok:1", 500));
    expect(d.answers.at(-1)).toContain("收下");
    expect(archive).not.toHaveBeenCalled();
  });
  it("可展開其他標籤", async () => {
    const db = makeDb(), edit = vi.fn(async () => ({})), d = makeDeps(); d.tg.editReplyMarkup = edit;
    await send(db, d, msg("https://example.com/a"));
    await send(db, d, cb("more:1", rows(db)[0].bot_message_id));
    expect(edit.mock.calls.at(-1)[2].inline_keyboard.flat().map((b) => b.text)).toEqual(expect.arrayContaining(["技術文章", "工具與開源", "課程學習"]));
  });
  it("Notion 失敗：保留待確認並回報", async () => {
    const db = makeDb(), archive = vi.fn(async () => { throw new Error("x"); }), d = makeDeps({ archive });
    await send(db, d, msg("https://example.com/a"));
    const mid = rows(db)[0].bot_message_id;
    await send(db, d, cb("ok:1", mid));
    expect(rows(db)[0].status).toBe("待確認");
    expect(d.sent.at(-1).text).toContain("寫入 Notion 失敗");
    expect(rows(db)[0].bot_message_id).toBe(mid); // 卡片還給使用者，可以再按一次「收下」
    d.archive = async () => "pg"; await send(db, d, cb("ok:1", mid));
    expect(rows(db)[0].status).toBe("已歸檔");
  });
  it("舊資料（無新欄位）仍可歸檔流程不出錯", async () => {
    const db = makeDb(), d = makeDeps();
    db.raw.prepare("INSERT INTO items (chat_id,message_id,src_key,summary,candidate_tags,status,bot_message_id,created_at) VALUES (42,5,'42:5:0','舊摘要','[\"其他\",\"AI 新聞\"]','待確認',500,'2026-01-01T00:00:00Z')").run();
    await send(db, d, cb("t:1:4", 500)); await send(db, d, cb("p:1:低", 500)); await send(db, d, cb("ok:1", 500));
    expect(rows(db)[0]).toMatchObject({ status: "已歸檔", depth: "短讀" }); // 沒有時長的舊項目：收下時依原文字數補上
  });
});

describe("事件紀錄（收藏流程）", () => {
  const evs = (db) => db.raw.prepare("SELECT item_id, type, source, user_id FROM events ORDER BY id").all();
  it("收藏 → saved＋summarize_call；歸檔 → archived；Gemini 失敗也記 summarize_call；Notion 失敗不記 archived", async () => {
    const db = makeDb(), d = makeDeps();
    await send(db, d, msg("https://example.com/a"));
    const mid = rows(db)[0].bot_message_id;
    await send(db, d, cb("ok:1", mid));
    expect(evs(db)).toEqual([
      { item_id: 1, type: "saved", source: "manual", user_id: 42 },
      { item_id: 1, type: "summarize_call", source: "manual", user_id: 42 },
      { item_id: 1, type: "archived", source: "manual", user_id: 42 },
    ]);
    const db2 = makeDb(), d2 = makeDeps({ summarize: async () => { throw new GeminiError("timeout"); }, archive: async () => { throw new Error("x"); } });
    await send(db2, d2, msg("https://example.com/b"));
    expect(evs(db2).map((e) => e.type)).toEqual(["saved", "summarize_call"]);
  });
  it("重送同一則 Telegram 更新不重複記 saved；重傳已取消的連結再記一次 saved", async () => {
    const db = makeDb(), d = makeDeps();
    const u = msg("https://example.com/a");
    await send(db, d, u); await send(db, d, u);
    expect(evs(db).filter((e) => e.type === "saved")).toHaveLength(1);
    db.raw.prepare("UPDATE items SET status='已取消'").run();
    await send(db, d, msg("https://example.com/a"));
    expect(evs(db).filter((e) => e.type === "saved")).toHaveLength(2);
  });
  it("已放生的項目不能再走確認卡，舊移除按鈕提示已放生", async () => {
    const db = makeDb(), d = makeDeps(); d.answers = []; d.tg.answerCallback = async (_i, t) => d.answers.push(t);
    await send(db, d, msg("https://example.com/a"));
    const mid = rows(db)[0].bot_message_id;
    db.raw.prepare("UPDATE items SET status='已放生'").run();
    await send(db, d, cb("p:1:高", mid));
    expect(d.answers.at(-1)).toBe("這筆已經放生了");
    await send(db, d, cb("rm:1", mid));
    expect(d.answers.at(-1)).toBe("這筆已經放生了");
  });
});
