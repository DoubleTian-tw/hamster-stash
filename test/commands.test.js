import { describe, it, expect, vi, afterEach } from "vitest";
import { COMMANDS, MENU_COMMANDS } from "../src/commands.js";
import { createTelegram } from "../src/telegram.js";
import { HELP, START, HINT } from "../src/handler.js";
import { buildDigest } from "../src/digest.js";
import { makeDb } from "./helpers.js";

const lineSet = (t) => new Set((/指令：(.*)$/m.exec(t)?.[1] ?? "").match(/\/\w+/g)?.map((s) => s.slice(1)) ?? []);
const bulletSet = (t) => new Set([...t.matchAll(/^• \/(\w+)/gm)].map((m) => m[1]));
const sorted = (s) => [...s].sort();
const source = COMMANDS.map((c) => c.command);

afterEach(() => vi.unstubAllGlobals());

describe("指令清單一致性", () => {
  it("來源有七個指令，含 learn 與 weekly", () => {
    expect(sorted(source)).toEqual(["help", "learn", "pending", "read", "remove", "save", "weekly"]);
  });
  it("setMyCommands 實際送出的指令 = 來源", async () => {
    let body;
    vi.stubGlobal("fetch", async (url, init) => { body = JSON.parse(init.body); return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) }; });
    await createTelegram({ TELEGRAM_BOT_TOKEN: "x" }).setMyCommands();
    expect(sorted(body.commands.map((c) => c.command))).toEqual(sorted(source));
    expect(body.commands).toEqual(MENU_COMMANDS);
    for (const c of body.commands) expect(c.description.length).toBeGreaterThan(0);
  });
  it("/help 條列 = 來源", () => expect(sorted(bulletSet(HELP))).toEqual(sorted(source)));
  it("/start、純文字提示、每週彙整的指令列 = 來源", async () => {
    expect(START).toContain("/help"); // /start 不列指令清單，指向 /help
    for (const t of [HINT, await buildDigest(makeDb())]) expect(sorted(lineSet(t))).toEqual(sorted(source));
  });
});
