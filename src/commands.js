/** 指令清單的唯一來源：選單、/help、/start、純文字提示、每週彙整都由此產生。新增指令只改這裡。 */
export const COMMANDS = [
  { command: "pending", menu: "查看待確認的收藏", help: "查看待確認的收藏，可直接點選收藏或重新摘要" },
  { command: "save", usage: "內容", menu: "補內容或存純文字", help: "補內容給待補的收藏，或存成新收藏" },
  { command: "remove", menu: "移除待確認的項目", help: "移除待確認或未摘要的項目（已歸檔的請到 Notion 刪除）" },
  { command: "read", menu: "閱讀收藏", help: "選重要度挑一則來讀，或救回放生的收藏；每天 08:00 也會推 3 則" },
  { command: "weekly", menu: "查看每週彙整", help: "手動查看每週彙整" },
  { command: "help", menu: "使用說明", help: "顯示這份說明" },
];

/** setMyCommands 的 payload */
export const MENU_COMMANDS = COMMANDS.map((c) => ({ command: c.command, description: c.menu }));

/** 「指令：/pending /save …」單行提示 */
export const COMMAND_LINE = "指令：" + COMMANDS.map((c) => "/" + c.command).join(" ");

/** /help 的指令條列 */
export const HELP_LINES = COMMANDS.map((c) => `• /${c.command}${c.usage ? " " + c.usage : ""}：${c.help}`).join("\n");
