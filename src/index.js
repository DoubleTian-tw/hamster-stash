import { handleUpdate } from "./handler.js";
import { sendDigest } from "./digest.js";
import { createTelegram } from "./telegram.js";
import { purgePendingInputs } from "./db.js";
import { markRead, syncFromNotion } from "./notion.js";
import { pushDaily, safeSync } from "./reading.js";

export const DAILY_CRON = "0 0 * * *"; // UTC 00:00 = 台灣 08:00

/** 依 cron 分流：每日只推一則；其餘（週日）維持清理＋彙整 */
export async function runScheduled(event, env, deps) {
  if (event?.cron === DAILY_CRON) return pushDaily(env, deps);
  await purgePendingInputs(env.DB, new Date(Date.now() - 7 * 86400000).toISOString()).catch(() => {});
  await safeSync(env, deps);
  await sendDigest(env, deps.tg, env.DB);
}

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
    ctx.waitUntil(runScheduled(event, env, { tg: createTelegram(env), markRead, sync: (e) => syncFromNotion(e, e.DB) }));
  },
};
