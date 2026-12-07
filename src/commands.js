import { COPY } from "./copy.js";

/** 指令清單的唯一來源：選單、/help、純文字提示、每週彙整都由此產生。文字在 copy.js 的 COPY.commands，新增指令改那裡並同步 handler.js 分派。 */
export const COMMANDS = COPY.commands;

/** setMyCommands 的 payload */
export const MENU_COMMANDS = COMMANDS.map((c) => ({ command: c.command, description: c.menu }));

/** 「指令：/pending /save …」單行提示 */
export const COMMAND_LINE = "指令：" + COMMANDS.map((c) => "/" + c.command).join(" ");

/** /help 的指令條列 */
export const HELP_LINES = COMMANDS.map((c) => `• /${c.command}${c.usage ? " " + c.usage : ""}：${c.help}`).join("\n");
