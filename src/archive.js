import { COPY, archived } from "./copy.js";
import * as db from "./db.js";
import { estimateItem } from "./estimate.js";
import { archiveToNotion, describeNotionError } from "./notion.js";
import { doneButtons, logEvent } from "./reading.js";
import { timeText } from "./telegram.js";

const { msg: M } = COPY;
const PENDING_AGE_MS = 12 * 60 * 60 * 1000;

/** 手動收下與每日自動歸檔共用相同的預選值、Notion 寫入與失敗復原規則 */
export async function archive(env, d, id, { msgId, cutoff } = {}) {
  const startedAt = await db.claimArchive(env.DB, id, msgId, cutoff);
  if (!startedAt) return;

  let item, page, archiveErr;
  let saved = false;
  try {
    item = await db.getItem(env.DB, id);
    // 舊待確認項目可能沒有時長，依原文字數換算
    if (!db.isDepth(item.depth)) {
      const { depth, est_minutes } = estimateItem(item);
      const fields = { depth, est_minutes, depth_rubric: db.DEPTH_RUBRIC };
      await db.update(env.DB, id, fields);
      Object.assign(item, fields);
    }
    const res = await (d.archive ?? archiveToNotion)(env, item).catch((e) => {
      archiveErr = e;
      return null;
    });
    if (res) {
      page = typeof res === "string" ? { id: res, url: null } : res;
      const notion_url = page.url || `https://www.notion.so/${String(page.id).replace(/-/g, "")}`;
      saved = await db.finishArchive(env.DB, id, startedAt, { id: page.id, url: notion_url });
      if (!saved) return;
      Object.assign(item, { notion_page_id: page.id, notion_url });
    }
  } finally {
    if (!saved) await db.finishArchive(env.DB, id, startedAt);
  }

  const chat = item.chat_id;
  if (!saved) {
    const why = archiveErr?.status ? `（${describeNotionError(archiveErr)}）` : "";
    console.error(JSON.stringify({ ev: "archive_error", status: archiveErr?.status ?? null, props: archiveErr?.props ?? [] }));
    await d.tg.sendMessage(chat, M.archiveFail(why));
    return;
  }

  await logEvent(env, id, db.EVENT.ARCHIVED, cutoff === undefined ? db.SOURCE.MANUAL : db.SOURCE.DAILY);
  if (item.bot_message_id) await d.tg.editReplyMarkup(chat, item.bot_message_id, { inline_keyboard: [] }).catch(() => {});
  const droppedNote = page.dropped?.length ? M.archivedDropped(page.dropped.join("」「")) : "";
  await d.tg.sendMessage(chat, `${archived()}\n${M.archivedInfo(item.selected_tag, item.importance, timeText(item), droppedNote)}`, { reply_markup: doneButtons(item) });
}

export async function archiveExpiredPending(env, d, scheduledTime) {
  const cutoff = new Date(scheduledTime - PENDING_AGE_MS).toISOString();
  for (const { id } of await db.listExpiredPending(env.DB, cutoff)) {
    try {
      await archive(env, d, id, { cutoff });
    } catch (e) {
      console.error(JSON.stringify({ ev: "auto_archive_error", id, status: e?.status ?? null }));
    }
  }
}
