import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

/** 以 node:sqlite 模擬 D1 的 prepare/bind/run/first/all */
export function makeDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8"));
  return {
    prepare(sql) {
      let args = [];
      const st = sqlite.prepare(sql);
      const o = {
        bind: (...a) => ((args = a), o),
        run: async () => ({ meta: { changes: Number(st.run(...args).changes) } }),
        first: async () => st.get(...args) ?? null,
        all: async () => ({ results: st.all(...args) }),
      };
      return o;
    },
    raw: sqlite,
  };
}

export function makeDeps(over = {}) {
  const sent = [];
  let n = 100;
  const deps = {
    sent,
    tg: {
      sendMessage: async (chat, text, extra) => (sent.push({ chat, text, extra }), { message_id: ++n }),
      editReplyMarkup: async () => ({}),
      answerCallback: async () => ({}),
      downloadPhoto: async () => ({ base64: "AAAA", mimeType: "image/jpeg" }),
    },
    fetchPage: async () => ({ ok: true, title: "標題", description: "內文", finalUrl: "x" }),
    summarize: async () => ({ summary: "a\nb\nc", tags: ["AI 新聞", "其他"], needsScreenshot: false, reason: "" }),
    archive: async () => "notion-page-1",
    ...over,
  };
  return deps;
}

export const ENV = (db) => ({ DB: db, ALLOWED_TELEGRAM_USER_ID: " 42\n", TELEGRAM_WEBHOOK_SECRET: "s3cret", TELEGRAM_BOT_TOKEN: "t" });
export const msg = (text, extra = {}) => ({ message: { message_id: Math.floor(Math.random() * 1e6), from: { id: 42 }, chat: { id: 42 }, text, ...extra } });
