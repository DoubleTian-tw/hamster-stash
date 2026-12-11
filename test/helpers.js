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
  const sent = [];
  let n = 100;
  const deps = {
    sent,
    tg: {
      sendMessage: async (chat, text, extra) => (sent.push({ chat, text, extra }), { message_id: ++n }),
      editReplyMarkup: async () => ({}),
      editText: async () => ({}),
      setMyCommands: async () => true,
      answerCallback: async () => ({}),
      downloadPhoto: async () => ({ base64: "AAAA", mimeType: "image/jpeg" }),
    },
    fetchPage: async () => ({ ok: true, title: "標題", description: "內文", finalUrl: "x" }),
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
