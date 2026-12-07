import { STATUS, EVENT, DEPTH, countByStatus, archivedSince, countEventsSince, countEventsByDepthSince, deepSessionStats, countUnreadByDepth, listInProgress, depthOf } from "./db.js";
import { clip } from "./telegram.js";
import { COMMAND_LINE } from "./commands.js";
import { itemTitle, taipeiDate } from "./notion.js";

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
  const rateLine = rate == null
    ? `${label}：—（本週沒有新增；看完＋放生 ${follow} 則）`
    : `${label}：${rate}%（看完＋放生 ${follow}／新增 ${newCount}）`;
  return { follow, delta, rate, rateLine };
}

export async function buildDigest(db, now = new Date()) {
  const since = new Date(now.getTime() - 7 * 86400000).toISOString();
  const [pending, done, unread, ev, evByDepth, deepUnread, sessions, inProgress] = await Promise.all([
    countByStatus(db, STATUS.PENDING), archivedSince(db, since), countByStatus(db, STATUS.DONE), countEventsSince(db, since),
    countEventsByDepthSince(db, since), countUnreadByDepth(db, DEPTH.DEEP), deepSessionStats(db, since, taipeiDate), listInProgress(db),
  ]);
  const { delta } = followUpStats(done.length, ev);
  const quickNew = done.filter((it) => depthOf(it) === DEPTH.QUICK).length;
  const { rateLine } = followUpStats(quickNew, evByDepth[DEPTH.QUICK] || {}, "⚡ 快讀本週有下文率");
  const unreadLine = `待閱讀 ${unread} 則（比上週 ${signed(delta)}）`;
  const deepLines = [
    `📖 深讀：待讀 ${deepUnread} 則；本週有挑的時段 ${sessions.sessions} 個，其中挑中的都有下文 ${sessions.followed} 個`,
    inProgress.length ? `進行中：\n${inProgress.map((it) => `• ${itemTitle(it)}`).join("\n")}` : "進行中：無",
  ];
  if (!pending && !done.length) return `本週沒有新收藏。\n${unreadLine}\n${rateLine}\n${deepLines.join("\n")}\n\n${COMMAND_LINE}`;
  const lines = ["📬 每週收藏彙整", `待確認：${pending} 筆`, unreadLine, rateLine, ...deepLines, ""];
  if (!done.length) lines.push("本週沒有新歸檔的項目。");
  else {
    lines.push(`本週新增（${done.length} 筆）`);
    done.sort((a, b) => (ORDER[a.importance] ?? 9) - (ORDER[b.importance] ?? 9) || a.created_at.localeCompare(b.created_at));
    for (const it of done) lines.push(`\n${MARK[it.status] || ""}【${it.importance}】${itemTitle(it)}\n標籤：${it.selected_tag}${it.url ? "\n" + it.url : ""}`);
  }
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
