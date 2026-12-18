import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";

/** 以 node:sqlite 模擬 D1 的 prepare/bind/run/first/all */
export function makeDb() {
  const sqlite = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) sqlite.exec(readFileSync(new URL(f, dir), "utf8"));
  return {
    prepare(sql) {
      let args = [];
      const st = sqlite.prepare(sql);
      const o = {
        bind: (...a) => ((args = a), o),
        run: async () => { const r = st.run(...args); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; },
        first: async () => st.get(...args) ?? null,
        all: async () => ({ results: st.all(...args) }),
      };
      return o;
    },
    raw: sqlite,
  };
}

export const R = (o = {}) => ({ title: "主題：結論", one_liner: "一句話", key_points: ["p1", "p2", "p3", "p4"], list_items: [], cautions: [], tags: ["AI 新聞", "其他"], content_type: "新聞資訊", hands_on_minutes: 0, level_override: null, importance: "中", importance_reason: "理由", is_truncated: false, needsScreenshot: false, reason: "", ...o });

export function makeDeps(over = {}) {
  const sent = []; // 聊天室現況：每則送出的訊息，被 editText 改過就是改後的樣子（佔位訊息換成確認卡後只剩卡片）
  const calls = []; // 原始呼叫順序：{ op: "send" | "edit" | "delete" | "action", ... }
  let n = 100;
  const deps = {
    sent,
    calls,
    tg: {
      sendMessage: async (chat, text, extra) => {
        const m = { chat, text, extra, message_id: ++n };
        sent.push(m);
        calls.push({ op: "send", chat, text, extra, message_id: m.message_id });
        return { message_id: m.message_id };
      },
      sendChatAction: async (chat, action) => void calls.push({ op: "action", chat, action }),
      deleteMessage: async (chat, message_id) => {
        calls.push({ op: "delete", chat, message_id });
        const i = sent.findIndex((m) => m.message_id === message_id);
        if (i >= 0) sent.splice(i, 1);
      },
      editReplyMarkup: async () => ({}),
      editText: async (chat, message_id, text, reply_markup) => {
        calls.push({ op: "edit", chat, message_id, text, reply_markup });
        const m = sent.find((x) => x.message_id === message_id);
        if (m) Object.assign(m, { text, extra: { reply_markup } });
        return {};
      },
      setMyCommands: async () => true,
      answerCallback: async () => ({}),
      downloadPhoto: async () => ({ base64: "AAAA", mimeType: "image/jpeg" }),
    },
    fetchPage: async () => ({ ok: true, title: "標題", description: "內文", body: "內文", finalUrl: "x" }),
    summarize: async () => R(),
    setStatus: async () => ({}),
    archive: async () => ({ id: "11111111-2222", url: "https://www.notion.so/page-abc" }),
    ...over,
  };
  return deps;
}

export const ENV = (db) => ({ DB: db, ALLOWED_TELEGRAM_USER_ID: " 42\n", TELEGRAM_WEBHOOK_SECRET: "s3cret", TELEGRAM_BOT_TOKEN: "t" });
let mid = 1000;
export const msg = (text, extra = {}) => ({ message: { message_id: ++mid, from: { id: 42 }, chat: { id: 42 }, text, ...extra } });

/** 攔截 editText 做斷言，同時保留 makeDeps 的聊天室模型（改過的訊息在 deps.sent 裡是改後的樣子） */
export function spyEdit(deps, fn) {
  const base = deps.tg.editText;
  deps.tg.editText = async (...a) => { await base(...a); return fn(...a); };
}

/** 排程時段的 scheduledTime（UTC）：每日 00:00（週二）、週日 01:00、週二／週四 12:30、週六 02:00 */
export const AT = {
  daily: Date.parse("2026-06-02T00:00:00Z"),
  weekly: Date.parse("2026-06-07T01:00:00Z"),
  deepTue: Date.parse("2026-06-02T12:30:00Z"),
  deepThu: Date.parse("2026-06-04T12:30:00Z"),
  deepSat: Date.parse("2026-06-06T02:00:00Z"),
};
