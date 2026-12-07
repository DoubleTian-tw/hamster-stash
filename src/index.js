import { handleUpdate } from "./handler.js";
import { createTelegram } from "./telegram.js";
import { setNotionStatus, syncFromNotion } from "./notion.js";
import { runScheduled } from "./scheduled.js";

function safeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    if (u.pathname !== "/telegram" || req.method !== "POST") return new Response("not found", { status: 404 });
    const secretOk = safeEqual(req.headers.get("X-Telegram-Bot-Api-Secret-Token"), env.TELEGRAM_WEBHOOK_SECRET);
    console.log(JSON.stringify({ ev: "webhook", secretOk }));
    if (!secretOk) return new Response("unauthorized", { status: 401 });
    let update;
    try { update = await req.json(); } catch { return new Response("bad request", { status: 400 }); }
    ctx.waitUntil(handleUpdate(update, env)); // 先回 200，避免 Telegram 因逾時重送
    return new Response("ok");
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduled(event, env, { tg: createTelegram(env), setStatus: setNotionStatus, sync: (e) => syncFromNotion(e, e.DB) }));
  },
};
