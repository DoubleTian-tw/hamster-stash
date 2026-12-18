import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { SCHEDULE, findJob } from "../src/schedule.js";
import { runScheduled } from "../src/scheduled.js";
import { makeDb, makeDeps, ENV, AT } from "./helpers.js";

const utc = (iso) => Date.parse(iso);
const DAY_NAMES = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

// --- 讀 wrangler.jsonc 的 cron（先去掉整行 // 註解再 parse） ---
const wranglerText = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
const wrangler = JSON.parse(wranglerText.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n"));

/** 展開 cron 單一欄位（支援 *、a,b、a-b、*​/n；星期欄只收 * 與 SUN–SAT 名稱，避免 0／1 起算歧義） */
function expand(field, min, max, names) {
  const out = new Set();
  for (const part of field.split(",")) {
    const [range, step = "1"] = part.split("/");
    let lo, hi;
    if (range === "*") [lo, hi] = [min, max];
    else {
      const [a, b = a] = range.split("-").map((x) => (names ? names.indexOf(x.toUpperCase()) : Number(x)));
      [lo, hi] = [a, b];
    }
    if (![lo, hi].every(Number.isInteger) || lo < min || hi > max) throw new Error(`看不懂的 cron 欄位：${field}`);
    for (let v = lo; v <= hi; v += Number(step)) out.add(v);
  }
  return out;
}
function cronSlots(expr) {
  const [mi, ho, dom, mo, dow] = expr.split(/\s+/);
  expect([dom, mo], "日期與月份欄位需為 *").toEqual(["*", "*"]);
  const minutes = expand(mi, 0, 59), hours = expand(ho, 0, 23), days = expand(dow, 0, 6, DAY_NAMES);
  const slots = [];
  for (const d of days) for (const h of hours) for (const m of minutes) slots.push({ day: d, hour: h, minute: m });
  return slots;
}
const key = (s) => `${s.day}-${s.hour}-${s.minute}`;

describe("排程表 findJob：每個時段觸發正確工作", () => {
  it("每日 00:00 UTC（台灣 08:00），七天都有 → daily", () => {
    for (let d = 1; d <= 7; d++) expect(findJob(utc(`2026-06-0${d}T00:00:00Z`))).toBe("daily");
  });
  it("週日 01:00 → weekly", () => expect(findJob(AT.weekly)).toBe("weekly"));
  it("週二、週四 12:30 → deep；週六 02:00 → deep", () => {
    expect(findJob(AT.deepTue)).toBe("deep");
    expect(findJob(AT.deepThu)).toBe("deep");
    expect(findJob(AT.deepSat)).toBe("deep");
  });
  it("cron 會喚醒但沒排工作的時段 → null（週一 01:00、週三 12:30、週日 02:00、00:30…）", () => {
    for (const t of ["2026-06-01T01:00:00Z", "2026-06-03T12:30:00Z", "2026-06-07T02:00:00Z", "2026-06-02T00:30:00Z", "2026-06-02T12:00:00Z", "2026-06-02T02:00:00Z", "2026-06-06T12:30:00Z", "2026-06-07T12:30:00Z"]) expect(findJob(utc(t)), t).toBeNull();
  });
  it("延遲觸發仍命中：半小時槽內（:00–:29／:30–:59）都算同一槽", () => {
    expect(findJob(utc("2026-06-02T00:00:07Z"))).toBe("daily");
    expect(findJob(utc("2026-06-02T00:29:59Z"))).toBe("daily");
    expect(findJob(utc("2026-06-07T01:12:00Z"))).toBe("weekly");
    expect(findJob(utc("2026-06-02T12:30:45Z"))).toBe("deep");
    expect(findJob(utc("2026-06-04T12:59:59Z"))).toBe("deep");
    expect(findJob(utc("2026-06-06T02:05:00Z"))).toBe("deep");
    // 跨槽就不算：週日 01:30 不是 weekly，週二 00:30 不是 daily
    expect(findJob(utc("2026-06-07T01:30:00Z"))).toBeNull();
  });
  it("沒有或不合法的 scheduledTime → null", () => {
    for (const v of [undefined, null, NaN, "abc"]) expect(findJob(v)).toBeNull();
  });
});

describe("runScheduled 依 scheduledTime 派工", () => {
  const setup = () => {
    const db = makeDb(), d = makeDeps();
    return { db, d, env: ENV(db) };
  };
  const spyAll = (db, d) => {
    const prepare = vi.spyOn(db, "prepare");
    const send = vi.spyOn(d.tg, "sendMessage");
    return { prepare, send };
  };
  const fetchSpy = () => vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("不該呼叫外部服務"); }));

  it("每日時段：推播邏輯有執行（碰了 D1）", async () => {
    const { db, d, env } = setup(); const s = spyAll(db, d);
    await runScheduled({ scheduledTime: AT.daily }, env, d);
    expect(s.prepare).toHaveBeenCalled();
  });
  it("週日時段：送出彙整並更新選單", async () => {
    const { db, d, env } = setup();
    d.tg.setMyCommands = vi.fn(async () => true);
    await runScheduled({ scheduledTime: AT.weekly }, env, d);
    expect(d.sent.length).toBe(1);
    expect(d.tg.setMyCommands).toHaveBeenCalled();
  });
  it("深讀時段（週二／週四／週六）都會執行（碰了 D1）", async () => {
    for (const t of [AT.deepTue, AT.deepThu, AT.deepSat]) {
      const { db, d, env } = setup(); const s = spyAll(db, d);
      await runScheduled({ scheduledTime: t }, env, d);
      expect(s.prepare, String(t)).toHaveBeenCalled();
    }
  });
  it("cron 喚醒但非排程時段：不碰 D1、Telegram、Gemini／網路", async () => {
    fetchSpy();
    try {
      for (const t of ["2026-06-01T01:00:00Z", "2026-06-03T12:30:00Z", "2026-06-02T00:30:00Z", "2026-06-07T01:30:00Z", "2026-06-02T12:00:00Z"]) {
        const { db, d, env } = setup(); const s = spyAll(db, d);
        await runScheduled({ scheduledTime: utc(t), cron: "0,30 0,1,2,12 * * *" }, env, d);
        expect(s.prepare, t).not.toHaveBeenCalled();
        expect(s.send, t).not.toHaveBeenCalled();
        expect(d.calls, t).toEqual([]);
        expect(fetch).not.toHaveBeenCalled();
      }
    } finally { vi.unstubAllGlobals(); }
  });
  it("延遲幾秒觸發仍派工；缺 scheduledTime 不派工", async () => {
    const a = setup(), sa = spyAll(a.db, a.d);
    await runScheduled({ scheduledTime: AT.daily + 9000 }, a.env, a.d);
    expect(sa.prepare).toHaveBeenCalled();
    const b = setup(), sb = spyAll(b.db, b.d);
    await runScheduled({}, b.env, b.d);
    expect(sb.prepare).not.toHaveBeenCalled();
  });
});

describe("排程範圍：wrangler.jsonc 的 cron 要涵蓋排程表", () => {
  it("只剩 1 個 cron（免費方案上限 5 個，空出額度）", () => {
    expect(wrangler.triggers.crons).toHaveLength(1);
  });
  it("排程表每一筆（每個星期）的時間都在 cron 涵蓋範圍內；忘記改 cron 這裡會失敗", () => {
    const covered = new Set(cronSlots(wrangler.triggers.crons[0]).map(key));
    for (const s of SCHEDULE) {
      expect([0, 30]).toContain(s.minute);
      for (const day of s.days) expect(covered.has(key({ day, hour: s.hour, minute: s.minute })), `${s.job} ${DAY_NAMES[day]} ${s.hour}:${s.minute} 不在 cron 涵蓋範圍`).toBe(true);
    }
  });
  it("cron 每個喚醒時段：有排的 findJob 命中，沒排的回 null（不會誤派）", () => {
    const scheduled = new Set(SCHEDULE.flatMap((s) => s.days.map((day) => key({ day, hour: s.hour, minute: s.minute }))));
    for (const slot of cronSlots(wrangler.triggers.crons[0])) {
      // 2026-06-07 是週日：以它為基準推出各星期的日期
      const t = Date.UTC(2026, 5, 7 + slot.day, slot.hour, slot.minute, 3);
      expect(findJob(t) !== null, key(slot)).toBe(scheduled.has(key(slot)));
    }
  });
  it("四項時間不變：每日 00:00；週日 01:00；週二、四 12:30；週六 02:00", () => {
    const flat = SCHEDULE.map((s) => `${s.job}|${s.days.join(",")}|${s.hour}:${s.minute}`);
    expect(flat).toEqual(["daily|0,1,2,3,4,5,6|0:0", "weekly|0|1:0", "deep|2,4|12:30", "deep|6|2:0"]);
  });
});
