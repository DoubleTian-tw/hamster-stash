import { STATUS, EVENT, DEPTH, countByStatus, archivedSince, countEventsSince, countEventsByDepthSince, deepSessionStats, countUnreadByDepth, listInProgress, depthOf } from "./db.js";
import { clip, safeTitle } from "./telegram.js";
import { COMMAND_LINE } from "./commands.js";
import { COPY, weeklyOpen } from "./copy.js";

const M = COPY.msg;
import { taipeiDate } from "./notion.js";

const ORDER = { 高: 0, 中: 1, 低: 2 };
const MARK = { [STATUS.READ]: "✅ ", [STATUS.RELEASED]: "🫳 " };
const signed = (n) => (n > 0 ? `+${n}` : n < 0 ? `${n}` : "±0");

/**
 * 回看指標（近 7 天）：
 * - 有下文率 = （done + released 事件數）÷ 本週新增則數（本週建立、已歸檔過的項目）
 * - 待讀量比上週增減 ≈ 本週新增 − done − released + revived（以事件推算）
 */
export function followUpStats(newCount, ev, label = "本週有下文率") {
  const follow = (ev[EVENT.DONE] || 0) + (ev[EVENT.RELEASED] || 0);
  const delta = newCount - follow + (ev[EVENT.REVIVED] || 0);
  const rate = newCount ? Math.round((follow / newCount) * 100) : null;
  const rateLine = rate == null ? M.digestRateNone(label, follow) : M.digestRate(label, rate, follow, newCount);
  return { follow, delta, rate, rateLine };
}

export async function buildDigest(db, now = new Date()) {
  const since = new Date(now.getTime() - 7 * 86400000).toISOString();
  const [pending, done, unread, ev, evByDepth, [midUnread, longUnread], sessions, inProgress] = await Promise.all([
    countByStatus(db, STATUS.PENDING), archivedSince(db, since), countByStatus(db, STATUS.DONE), countEventsSince(db, since),
    countEventsByDepthSince(db, since), Promise.all([countUnreadByDepth(db, DEPTH.MID), countUnreadByDepth(db, DEPTH.LONG)]), deepSessionStats(db, since, taipeiDate), listInProgress(db),
  ]);
  const { delta } = followUpStats(done.length, ev);
  const quickNew = done.filter((it) => depthOf(it) === DEPTH.SHORT).length;
  const { rateLine } = followUpStats(quickNew, evByDepth[DEPTH.SHORT] || {}, M.digestQuickLabel);
  const unreadLine = M.digestUnread(unread, signed(delta));
  const deepLines = [
    M.digestDeep(midUnread, longUnread, sessions.sessions, sessions.followed),
    inProgress.length ? `${M.digestInProgressHead}\n${inProgress.map((it) => `• ${safeTitle(it)}`).join("\n")}` : M.digestInProgressNone,
  ];
  const read = ev[EVENT.DONE] || 0, drop = ev[EVENT.RELEASED] || 0;
  const open = weeklyOpen(read, drop, now);
  done.sort((a, b) => (ORDER[a.importance] ?? 9) - (ORDER[b.importance] ?? 9) || a.created_at.localeCompare(b.created_at));
  const newList = done.map((it) => `\n${MARK[it.status] || ""}【${it.importance}】${safeTitle(it)}\n${M.digestTag(it.selected_tag)}${it.url ? "\n" + it.url : ""}`);

  // 低能量週（看完＋放生都沒有）：只有一句無壓力的話，不列待閱讀總數、有下文率與上週比較，也不出現「0 則」
  if (read + drop === 0) {
    const lines = [open, ""];
    if (pending) lines.push(M.digestPending(pending));
    if (done.length) lines.push(M.digestNewHead(done.length), ...newList);
    return clip(lines.join("\n"), 4096 - 60) + `\n\n${COMMAND_LINE}`;
  }

  const lines = [open, "", M.digestTitle, M.digestPending(pending), unreadLine, rateLine, ...deepLines, ""];
  if (!done.length) lines.push(M.digestNoNew);
  else lines.push(M.digestNewHead(done.length), ...newList);
  return clip(lines.join("\n"), 4096 - 60) + `\n\n${COMMAND_LINE}`;
}

/** 只推送彙整訊息（週日 cron 與 /weekly 共用，無副作用） */
export async function pushDigest(env, tg, db, chatId = Number(env.ALLOWED_TELEGRAM_USER_ID)) {
  await tg.sendMessage(chatId, await buildDigest(db));
}

/** 週日 cron：推送彙整後順便更新指令選單（冪等；失敗不影響彙整） */
export async function sendDigest(env, tg, db) {
  await pushDigest(env, tg, db);
  await tg.setMyCommands().catch(() => {});
}
