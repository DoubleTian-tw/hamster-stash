// 排程單一來源：wrangler.jsonc 只留一個涵蓋所有時段的 cron，實際該跑哪項工作由這張表決定。
// 時間一律 UTC；days 為星期（0=週日 … 6=週六），minute 只會是 0 或 30（半小時槽）。
// 新增或調整時段時，要同步確認 wrangler.jsonc 的 cron 仍涵蓋（test/schedule.test.js 會檢查）。
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

export const SCHEDULE = [
  { job: "daily", days: ALL_DAYS, hour: 0, minute: 0 }, // 台灣每日 08:00：每日推播
  { job: "weekly", days: [0], hour: 1, minute: 0 }, // 台灣週日 09:00：週彙整
  { job: "deep", days: [2, 4], hour: 12, minute: 30 }, // 台灣週二、週四 20:30：深讀
  { job: "deep", days: [6], hour: 2, minute: 0 }, // 台灣週六 10:00：深讀
];

/** 依 scheduledTime（毫秒時間戳或 Date）的 UTC 星期／時／半小時槽查表；查不到回 null。
 *  分鐘 0–29 視為 :00、30–59 視為 :30，Cloudflare 延遲幾秒觸發也能命中。 */
export function findJob(scheduledTime) {
  const t = new Date(scheduledTime);
  if (scheduledTime == null || Number.isNaN(t.getTime())) return null;
  const day = t.getUTCDay(), hour = t.getUTCHours(), minute = t.getUTCMinutes() < 30 ? 0 : 30;
  return SCHEDULE.find((s) => s.hour === hour && s.minute === minute && s.days.includes(day))?.job ?? null;
}
