import { sendDigest } from "./digest.js";
import { purgePendingInputs } from "./db.js";
import { pushDaily, pushDeepSession, safeSync } from "./reading.js";
import { archiveExpiredPending } from "./archive.js";

// 主模組（index.js）只能有 default 匯出：workerd 會把具名匯出當成 entrypoint 檢查，常數會讓 Worker 起不來
export const DAILY_CRON = "0 0 * * *"; // UTC 00:00 = 台灣 08:00
export const DEEP_CRONS = ["30 12 * * TUE,THU", "0 2 * * SAT"]; // 台灣週二、週四 20:30 與週六 10:00

/** 依 cron 分流：每日推 3 則短讀；深讀時段；其餘（週日）維持清理＋彙整 */
export async function runScheduled(event, env, deps) {
  if (event?.cron === DAILY_CRON) {
    await archiveExpiredPending(env, deps, event.scheduledTime ?? Date.now());
    return pushDaily(env, deps);
  }
  if (DEEP_CRONS.includes(event?.cron)) return pushDeepSession(env, deps);
  await purgePendingInputs(env.DB, new Date(Date.now() - 7 * 86400000).toISOString()).catch(() => {});
  await safeSync(env, deps);
  await sendDigest(env, deps.tg, env.DB);
}
