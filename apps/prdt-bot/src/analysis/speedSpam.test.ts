import { describe, it, expect } from "vitest";
import { spamEvents, scoreSpam, followSteps, followStats, formatSpamEvent, parseBands, controlRows, shortRunRules, alertsPerDay, runningLosers, DEFAULT_SPAM_PARAMS, type LiveBet } from "./speedSpam.js";
import { SpeedSpamWatcher, liveLost } from "../watch/speedSpamWatch.js";
import { USDC, type SpeedBet, type SpeedCache } from "../feed/speedMarkets.js";
import type { ScoredBet } from "./speedBursts.js";
import type { Alert } from "../alerts.js";
import type { Candle } from "../feed/binance.js";

/** The 5+ bet band on its own (as before the 0/3–1/4 scoreboards were added). */
const P5 = { ...DEFAULT_SPAM_PARAMS, minBets: 5, noFloorUpTo: 0 };

const MIN = 60_000;
const T0 = Date.parse("2026-01-14T00:00:00Z");
/** One bet every 5 minutes settling 1 minute later; "W" won, "L" lost. */
const run = (s: string, side: "UP" | "DOWN" = "DOWN", wallet = 1, from = T0): ScoredBet[] =>
  [...s].map((x, i) => ({ createdAt: from + i * 5 * MIN, strikeTime: from + (i * 5 + 1) * MIN, strikePrice: 100, direction: side, wallet, lost: x === "L" }));

const spamEvents5 = (b: ScoredBet[], p = P5) => spamEvents(b, p);

describe("short-run scoreboards (default): 0/2, 0/3, 0/4, 1/3, 1/4", () => {
  it("fires on 0 of 2, 1 of 3, 0 of 4 and 1 of 4, at the bet that makes it", () => {
    expect(spamEvents(run("LLL"))).toMatchObject([{ wins: 0, bets: 2, time: T0 + 6 * MIN }]); // 0/2 is first
    expect(spamEvents(run("WL"))).toEqual([]); // 1 of 2 doesn't count
    expect(spamEvents(run("WLL"))).toMatchObject([{ wins: 1, bets: 3 }]); // 1 of 2 no, then 1 of 3

    expect(spamEvents(run("LWL"))).toMatchObject([{ wins: 1, bets: 3 }]);
    expect(spamEvents(run("WWLL"))).toEqual([]); // 2 of 4
    expect(spamEvents(run("WLWLL"))).toEqual([]); // 1/3? no: 2 of 3, 2 of 4, 2 of 5
    expect(spamEvents(run("WWLLLL"))).toMatchObject([{ wins: 2, bets: 6 }]); // the 5+ band still works
  });
  it("fires once per run, not again as it grows", () => {
    expect(spamEvents(run("LLLLLLL"))).toHaveLength(1);
  });
  it("needs 2 bets, nearly all on one side", () => {
    expect(spamEvents(run("L"))).toEqual([]);
    expect(spamEvents([...run("L", "UP", 1, T0 - 10 * MIN), ...run("LL")])).toEqual([]); // 2 of 3 on one side
  });
});

describe("losing right now (before expiry)", () => {
  const lb = (state: LiveBet["state"], i: number, direction: "UP" | "DOWN" = "DOWN", wallet = 1): LiveBet => ({ wallet, direction, createdAt: T0 + i * MIN, strikeTime: T0 + (i + 10) * MIN, state });
  const now = T0 + 5 * MIN;
  it("flags 3+ bets lost or behind, at least one still running, none ahead and no win", () => {
    expect(runningLosers([lb("losing", 0), lb("losing", 1), lb("losing", 2)], now)).toMatchObject([{ side: "DOWN", bets: 3, running: 3, wins: 0 }]);
    expect(runningLosers([lb("losing", 0), lb("losing", 1)], now)).toEqual([]);
    expect(runningLosers([lb("losing", 0), lb("losing", 1), lb("winning", 2)], now)).toEqual([]);
    expect(runningLosers([lb("losing", 0), lb("losing", 1), lb("losing", 2), lb("won", -20)], now)).toEqual([]);
    expect(runningLosers([lb("losing", 0), lb("losing", 1), lb("losing", 2), lb("losing", 3, "UP")], now)).toEqual([]); // 3 of 4 on one side
  });
  it("says it's early and never names the wallet", () => {
    const [e] = runningLosers([lb("losing", 0), lb("losing", 1), lb("losing", 2)], now);
    const t = formatSpamEvent("BTC", e!);
    expect(t).toContain("losing right now");
    expect(t).toContain("3 still running");
    expect(t).not.toContain("0x");
  });
});

describe("spam events", () => {
  it("fires when a same-side run first settles at 1/4–1/3 won (2 of 7), once", () => {
    expect(spamEvents5(run("LLWLLLWL"))).toEqual([{ time: T0 + 31 * MIN, side: "DOWN", wins: 2, bets: 7, since: T0, wallet: 1 }]);
    expect(spamEvents5(run("LLWLLLL"))).toEqual([]); // 1 of 5 (20%) no longer counts
  });
  it("includes 1/3 exactly and excludes above 1/3 and below 1/4", () => {
    expect(spamEvents5(run("WWLLLL"))).toMatchObject([{ wins: 2, bets: 6 }]);
    expect(spamEvents5(run("WWWLLL"))).toEqual([]);
    expect(spamEvents5(run("LLLLLL"))).toEqual([]);
  });
  it("needs one wallet and one side", () => {
    expect(spamEvents5(run("LLWLWL").map((b, i) => ({ ...b, wallet: i })))).toEqual([]);
    expect(spamEvents5([...run("LLWLWL"), ...run("LL", "UP")])).toEqual([]);
    expect(spamEvents5([...run("LLWLWL"), ...run("LL", "UP", 2)])).toHaveLength(1);
  });
  it("ignores bets older than the window, long expiries and unknown results", () => {
    expect(spamEvents5(run("LLWLWL"), { ...P5, windowMs: 20 * MIN })).toEqual([]);
    expect(spamEvents5(run("LLWLWL").map((b) => ({ ...b, createdAt: b.strikeTime - 16 * MIN })))).toEqual([]);
    expect(spamEvents5(run("LLWLWL").map((b, i) => (i === 0 ? { ...b, lost: null } : b)))).toEqual([]);
  });
  it("scores both sides from the 5m close at or after the event", () => {
    const bars: Candle[] = Array.from({ length: 40 }, (_, i) => ({ openTime: T0 + i * 5 * MIN, open: 0, high: 0, low: 0, close: 100 - i, volume: 1, closeTime: 0 }));
    const [r] = scoreSpam(spamEvents5(run("LLWLWL")), bars, T0, T0 + 86_400_000, [30]);
    expect([r!.withSide.wins, r!.against.wins, r!.withSide.n]).toEqual([1, 0, 1]);
  });
});

describe("live tracker", () => {
  const live = (s: string): SpeedBet[] =>
    run(s).map((b, i) => ({ market: `0xm${i}`, wallet: "0xsecretwallet", asset: "BTC", createdAt: b.createdAt, strikeTime: b.strikeTime, strikePrice: 100, direction: b.direction, buyin: 5e6, block: i, collateral: USDC, onchainUserWon: !b.lost }));
  it("scores an unresolved bet by OKX's own move; waits until it has expired", async () => {
    const b: SpeedBet = { ...live("L")[0]!, onchainUserWon: undefined };
    const px = async (_: string, t: number) => (t < b.strikeTime ? 100 : 101);
    expect(await liveLost(b, b.strikeTime + 5000, px)).toBe(true);
    expect(await liveLost({ ...b, direction: "UP" }, b.strikeTime + 5000, px)).toBe(false);
    expect(await liveLost(b, b.strikeTime - 1, px)).toBeNull();
    expect(await liveLost(b, b.strikeTime + 5000, async () => null)).toBeNull();
  });
  it("alerts once per event, never names the wallet, and skips other collateral and old events", async () => {
    const make = (bets: SpeedBet[]) => {
      const sent: Alert[] = [];
      const recent = async (): Promise<SpeedCache> => ({ address: "", toBlock: 1, bets });
      return { sent, w: new SpeedSpamWatcher("BTC", { dispatch: async (a: Alert) => void sent.push(a) } as never, null, P5, recent, async () => {}, async () => null, undefined, async () => []) };
    };
    const now = T0 + 27 * MIN; // the 6th bet settles at 26 min: 2 of 6 won
    const a = make(live("LLWLWL"));
    await a.w.scan(now);
    await a.w.scan(now + MIN);
    expect(a.sent).toHaveLength(1);
    expect(a.sent[0]!.kind).toBe("info");
    expect(a.sent[0]!.reason).toContain("2 of 6");
    expect(a.sent[0]!.reason).not.toContain("0x");
    const o = make(live("LLWLWL").map((b) => ({ ...b, collateral: "0xother" })));
    await o.w.scan(now);
    expect(o.sent).toEqual([]);
    const old = make(live("LLWLWL"));
    await old.w.scan(now + 60 * MIN);
    expect(old.sent).toEqual([]);
  });
  it("does not alert twice when a late on-chain result shifts the event", async () => {
    let bets = live("LLWLWL");
    const sent: Alert[] = [];
    const recent = async (): Promise<SpeedCache> => ({ address: "", toBlock: 1, bets });
    const w = new SpeedSpamWatcher("BTC", { dispatch: async (a: Alert) => void sent.push(a) } as never, null, P5, recent, async () => {}, async () => null, undefined, async () => []);
    await w.scan(T0 + 27 * MIN);
    // The contract says the third bet lost after all; the 5th and 7th win, so the event moves to the 7th bet.
    bets = live("LLLLWLW");
    await w.scan(T0 + 32 * MIN);
    expect(sent).toHaveLength(1);
  });
  it("formats without a direction call", () => {
    expect(formatSpamEvent("BTC", { time: 0, side: "DOWN", wins: 1, bets: 5, since: 0, wallet: 3 })).toContain("tracking only");
  });
});

describe("after the alert", () => {
  const m = (closes: number[]): Candle[] => closes.map((p, i) => ({ openTime: T0 + i * MIN, open: i === 0 ? p : closes[i - 1]!, high: Math.max(p, i === 0 ? p : closes[i - 1]!), low: Math.min(p, i === 0 ? p : closes[i - 1]!), close: p, volume: 1, closeTime: 0 }));
  const e = { time: T0 + 3 * MIN, since: T0, side: "DOWN" as const };
  const P = { periodMs: 8 * MIN, fadeShare: 1 / 3, minRun: 0.001 };
  const stages = (closes: number[], side: "UP" | "DOWN" = "DOWN") => followSteps({ ...e, side }, m(closes), P).map((x) => x.stage);
  it("calls the fade, a failed fade, and the return", () => {
    expect(stages([1000, 1010, 1020, 1030, 1028])).toEqual([]);
    expect(stages([1000, 1010, 1020, 1030, 1020])).toEqual(["fading"]);
    expect(stages([1000, 1010, 1020, 1030, 1020, 1035])).toEqual(["fading", "resumed"]);
    expect(stages([1000, 1010, 1020, 1030, 1020, 1035, 1000, 1050])).toEqual(["fading", "resumed", "returned"]);
    expect(stages([1000, 990, 980, 970, 980], "UP")).toEqual(["fading"]);
  });
  it("ends when the period is over, and follows nothing without a run or once already back", () => {
    expect(stages([1000, 1010, 1020, 1030, 1031, 1032, 1033, 1034, 1035, 1036, 1037, 1038])).toEqual(["ended"]);
    expect(stages([1000, 1000, 1000, 1000, 1000])).toEqual([]);
    expect(stages([1000, 1010, 1000, 999, 998, 997])).toEqual([]);
  });
  it("measures the further move against the trader after the alert", () => {
    const s = followStats([{ ...e, wins: 1, bets: 5, wallet: 1 }], m([1000, 1010, 1020, 1030, 1050, 1020, 990, 990, 990, 990, 990, 990]), T0, T0 + 86_400_000, P, [1]);
    expect([s.followed, s.faded, s.returned]).toEqual([1, 1, 1]);
    expect(s.adverse[0]).toBeCloseTo(1050 / 1020 - 1);
  });
  it("sends the steps live, once each, then stops", async () => {
    const closes = [100, 101, 102, 101, 102, 103, ...Array<number>(21).fill(103), 101, 101, 99.9, 99.9];
    const bets: SpeedBet[] = run("LLWLWL").map((b, i) => ({ market: `0xm${i}`, wallet: "0xsecret", asset: "BTC", createdAt: b.createdAt, strikeTime: b.strikeTime, strikePrice: 100, direction: b.direction, buyin: 5e6, block: i, collateral: USDC, onchainUserWon: !b.lost }));
    const sent: Alert[] = [];
    const bars = async (_: string, __: number, now: number) => m(closes).filter((x) => x.openTime + MIN <= now);
    const w = new SpeedSpamWatcher("BTC", { dispatch: async (a: Alert) => void sent.push(a) } as never, null, P5, async () => ({ address: "", toBlock: 1, bets }), async () => {}, async () => null, undefined, bars);
    for (let k = 27; k <= 35; k++) await w.scan(T0 + k * MIN);
    expect(sent.map((a) => [...a.reason][0])).toEqual(["👀", "🔄", "✅"]);
    expect(sent.map((a) => a.reason).join()).not.toContain("0x");
  });
});

describe("history bands and control", () => {
  it("parses lo-hi and <hi bands", () => {
    const [a, b, c] = parseBands("1/4-1/3, 1/5-1/3,<1/4");
    expect(a).toMatchObject({ label: "won 1/4–1/3", lo: 0.25 });
    expect(a!.hi).toBeCloseTo(1 / 3);
    expect(b!.lo).toBeCloseTo(0.2);
    expect(c).toMatchObject({ label: "won under 1/4 (for comparison)", lo: 0 });
    expect(c!.hi).toBeLessThan(0.25);
    expect(() => parseBands("1/3-1/4")).toThrow();
    expect(() => parseBands("0.4")).toThrow();
  });
  it("the old 1/5–1/3 band still catches 1 of 5", () => {
    const [old] = parseBands("1/5-1/3");
    expect(spamEvents5(run("LLWLLLL"), { ...DEFAULT_SPAM_PARAMS, minWinRate: old!.lo, maxWinRate: old!.hi })).toHaveLength(1);
  });
  it("control draws repeatable random closes away from events and scores both sides", () => {
    const bars: Candle[] = Array.from({ length: 300 }, (_, i) => ({ openTime: T0 + i * 5 * MIN, open: 0, high: 0, low: 0, close: 100 + i, volume: 1, closeTime: 0 }));
    const end = T0 + 300 * 5 * MIN;
    const ev = [{ time: T0 + 100 * 5 * MIN }];
    const a = controlRows(ev, bars, T0, end, 60 * MIN, 200, 7, [30]);
    expect(controlRows(ev, bars, T0, end, 60 * MIN, 200, 7, [30])).toEqual(a);
    // Rising prices: UP always wins, DOWN never; draws near the end lack an exit bar.
    expect(a[0]!.up.rate).toBe(1);
    expect(a[0]!.down.wins).toBe(0);
    expect(a[0]!.up.n).toBeGreaterThan(150);
    expect(controlRows([], bars, T0, end, 60 * MIN, 0, 7, [30])[0]!.up.n).toBe(0);
  });
});

describe("short-run history rules", () => {
  const rules = shortRunRules(120 * MIN);
  const rule = (label: string) => rules.find((r) => r.label === label)!.p;
  it("lists the live default, each scoreboard, and the old 5+ band", () => {
    expect(rules.map((r) => r.label)).toEqual(["live default (0–1 of 3–4, or 1/4–1/3 of 5+)", "exactly 0/3", "exactly 1/3", "exactly 0/4", "exactly 1/4", "old 5+ band 1/4–1/3"]);
    expect(rules[0]!.p).toEqual({ ...DEFAULT_SPAM_PARAMS, windowMs: 120 * MIN });
  });
  it("each scoreboard fires only on its own exact count at the triggering bet", () => {
    expect(spamEvents(run("LLL"), rule("exactly 0/3"))).toMatchObject([{ wins: 0, bets: 3 }]);
    expect(spamEvents(run("LLL"), rule("exactly 1/3"))).toEqual([]);
    expect(spamEvents(run("LLLL"), rule("exactly 0/4"))).toMatchObject([{ wins: 0, bets: 4 }]);
    expect(spamEvents(run("WLL"), rule("exactly 1/3"))).toMatchObject([{ wins: 1, bets: 3 }]);
    expect(spamEvents(run("WLLL"), rule("exactly 1/4"))).toMatchObject([{ wins: 1, bets: 4 }]);
    // 1 of 4 after a 1 of 3: the 1/4 scoreboard still fires on its own (the live rule would not, being already on).
    expect(spamEvents(run("WLLL"), rule("exactly 1/3"))).toMatchObject([{ wins: 1, bets: 3 }]);
    expect(spamEvents(run("WLLL"))).toHaveLength(1);
    expect(spamEvents(run("WWLL"), rule("exactly 1/4"))).toEqual([]);
    // A run that grows past 4 fires 0/4 once, at the 4th bet, not at the 5th.
    expect(spamEvents(run("LLLLL"), rule("exactly 0/4"))).toMatchObject([{ wins: 0, bets: 4, time: T0 + 16 * MIN }]);
  });
  it("the old band needs 5 bets and 1/4–1/3 won", () => {
    expect(spamEvents(run("LLLL"), rule("old 5+ band 1/4–1/3"))).toEqual([]);
    expect(spamEvents(run("WWLLLL"), rule("old 5+ band 1/4–1/3"))).toMatchObject([{ wins: 2, bets: 6 }]);
  });
  it("counts alerts per UTC day, quiet days included", () => {
    const D = 86_400_000;
    const ev = [0.1, 0.2, 0.3, 2.5].map((d) => ({ time: T0 + d * D }));
    expect(alertsPerDay(ev, T0, T0 + 4 * D)).toMatchObject({ days: 4, median: 0.5, busiest: 3, busiestDay: "2026-01-14", activeDays: 2, mean: 1 });
    expect(alertsPerDay([], T0, T0 + 3 * D)).toMatchObject({ days: 3, median: 0, busiest: 0 });
  });
});

describe("live tracker: losing right now", () => {
  it("alerts before the bets settle when 3 running bets are all behind, then not again when they settle", async () => {
    const now = T0 + 6 * MIN;
    const open: SpeedBet[] = [0, 1, 2].map((i) => ({ market: `0xo${i}`, wallet: "0xsecret", asset: "BTC", createdAt: T0 + i * MIN, strikeTime: T0 + (i + 10) * MIN, strikePrice: 100, direction: "DOWN", buyin: 5e6, block: i, collateral: USDC }));
    const sent: Alert[] = [];
    const price = async (_a: string, t: number) => (t >= now - 5000 ? 101 : 100); // up since they were placed: DOWN bets behind
    const w = new SpeedSpamWatcher("BTC", { dispatch: async (a: Alert) => void sent.push(a) } as never, null, DEFAULT_SPAM_PARAMS, async () => ({ address: "", toBlock: 1, bets: open }), async () => {}, price, undefined, async () => []);
    await w.scan(now);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.reason).toContain("losing right now");
    expect(sent[0]!.reason).not.toContain("0x");
    await w.scan(now + MIN);
    expect(sent).toHaveLength(1);
  });
});

describe("live tracker: dry-run paper bets", () => {
  it("paper-trades each alert with and against, settles at 30m, and sends the record on Sunday evening once", async () => {
    const sun = Date.UTC(2026, 11, 20, 18, 5); // Sunday 18:05 UTC
    const now = sun;
    const open: SpeedBet[] = [0, 1, 2].map((i) => ({ market: `0xp${i}`, wallet: "0xsecret", asset: "BTC", createdAt: now - (6 - i) * MIN, strikeTime: now + (i + 4) * MIN, strikePrice: 100, direction: "DOWN", buyin: 5e6, block: i, collateral: USDC }));
    const sent: Alert[] = [];
    const price = async (_a: string, t: number) => (t >= now - 5000 ? (t >= now + 29 * MIN ? 99 : 101) : 100);
    const w = new SpeedSpamWatcher("BTC", { dispatch: async (a: Alert) => void sent.push(a) } as never, null, DEFAULT_SPAM_PARAMS, async () => ({ address: "", toBlock: 1, bets: open }), async () => {}, price, undefined, async () => []);
    await w.scan(now);
    expect(w.paperBook.map((b) => [b.rule, b.side, b.trigger, b.entry])).toEqual([["with", "DOWN", "running", 101], ["against", "UP", "running", 101]]);
    await w.scan(now + 31 * MIN);
    expect(w.paperBook.map((b) => b.won)).toEqual([true, false]); // 101 → 99: DOWN won
    const records = sent.filter((a) => a.reason.includes("dry-run bot"));
    expect(records).toHaveLength(1);
    await w.scan(now + 40 * MIN);
    expect(sent.filter((a) => a.reason.includes("dry-run bot"))).toHaveLength(1);
  });
});
