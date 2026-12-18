import { sendDigest } from "./digest.js";
import { purgePendingInputs } from "./db.js";
import { pushDaily, pushDeepSession, safeSync } from "./reading.js";
import { archiveExpiredPending } from "./archive.js";
import { findJob } from "./schedule.js";

/** 依 event.scheduledTime 查 src/schedule.js 的排程表派工：每日推 3 則短讀；深讀時段；週日清理＋彙整。
 *  cron 會喚醒但表上沒有的時段，直接結束，不碰 D1、Gemini、Telegram。 */
export async function runScheduled(event, env, deps) {
  const job = findJob(event?.scheduledTime);
  if (job === "daily") {
    await archiveExpiredPending(env, deps, event.scheduledTime);
    return pushDaily(env, deps);
  }
  if (job === "deep") return pushDeepSession(env, deps);
  if (job === "weekly") {
    await purgePendingInputs(env.DB, new Date(Date.now() - 7 * 86400000).toISOString()).catch(() => {});
    await safeSync(env, deps);
    await sendDigest(env, deps.tg, env.DB);
  }
}
