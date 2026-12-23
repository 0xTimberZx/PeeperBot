import { describe, it, expect } from "vitest";
import { spamEvents, scoreSpam, formatSpamEvent, DEFAULT_SPAM_PARAMS } from "./speedSpam.js";
import { SpeedSpamWatcher, liveLost } from "../watch/speedSpamWatch.js";
import { USDC, type SpeedBet, type SpeedCache } from "../feed/speedMarkets.js";
import type { ScoredBet } from "./speedBursts.js";
import type { Alert } from "../alerts.js";
import type { Candle } from "../feed/binance.js";

const MIN = 60_000;
const T0 = Date.parse("2026-01-14T00:00:00Z");
/** One bet every 5 minutes settling 1 minute later; "W" won, "L" lost. */
const run = (s: string, side: "UP" | "DOWN" = "DOWN", wallet = 1, from = T0): ScoredBet[] =>
  [...s].map((x, i) => ({ createdAt: from + i * 5 * MIN, strikeTime: from + (i * 5 + 1) * MIN, strikePrice: 100, direction: side, wallet, lost: x === "L" }));

describe("spam events", () => {
  it("fires when the 5th same-side bet settles at 1 of 5 won, once", () => {
    expect(spamEvents(run("LLWLLLL"))).toEqual([{ time: T0 + 21 * MIN, side: "DOWN", wins: 1, bets: 5, wallet: 1 }]);
  });
  it("includes 1/3 exactly and excludes above 1/3 and below 1/5", () => {
    expect(spamEvents(run("WWLLLL"))).toMatchObject([{ wins: 2, bets: 6 }]);
    expect(spamEvents(run("WWWLLL"))).toEqual([]);
    expect(spamEvents(run("LLLLLL"))).toEqual([]);
  });
  it("needs one wallet and one side", () => {
    expect(spamEvents(run("LLWLL").map((b, i) => ({ ...b, wallet: i })))).toEqual([]);
    expect(spamEvents([...run("LLWLL"), ...run("LL", "UP")])).toEqual([]);
    expect(spamEvents([...run("LLWLL"), ...run("LL", "UP", 2)])).toHaveLength(1);
  });
  it("ignores bets older than the window, long expiries and unknown results", () => {
    expect(spamEvents(run("LLWLL"), { ...DEFAULT_SPAM_PARAMS, windowMs: 20 * MIN })).toEqual([]);
    expect(spamEvents(run("LLWLL").map((b) => ({ ...b, createdAt: b.strikeTime - 16 * MIN })))).toEqual([]);
    expect(spamEvents(run("LLWLL").map((b, i) => (i === 0 ? { ...b, lost: null } : b)))).toEqual([]);
  });
  it("scores both sides from the 5m close at or after the event", () => {
    const bars: Candle[] = Array.from({ length: 40 }, (_, i) => ({ openTime: T0 + i * 5 * MIN, open: 0, high: 0, low: 0, close: 100 - i, volume: 1, closeTime: 0 }));
    const [r] = scoreSpam(spamEvents(run("LLWLL")), bars, T0, T0 + 86_400_000, [30]);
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
      return { sent, w: new SpeedSpamWatcher("BTC", { dispatch: async (a: Alert) => void sent.push(a) } as never, null, DEFAULT_SPAM_PARAMS, recent, async () => {}, async () => null) };
    };
    const now = T0 + 22 * MIN;
    const a = make(live("LLWLL"));
    await a.w.scan(now);
    await a.w.scan(now + MIN);
    expect(a.sent).toHaveLength(1);
    expect(a.sent[0]!.kind).toBe("info");
    expect(a.sent[0]!.reason).toContain("1 of 5");
    expect(a.sent[0]!.reason).not.toContain("0x");
    const o = make(live("LLWLL").map((b) => ({ ...b, collateral: "0xother" })));
    await o.w.scan(now);
    expect(o.sent).toEqual([]);
    const old = make(live("LLWLL"));
    await old.w.scan(now + 60 * MIN);
    expect(old.sent).toEqual([]);
  });
  it("formats without a direction call", () => {
    expect(formatSpamEvent("BTC", { time: 0, side: "DOWN", wins: 1, bets: 5, wallet: 3 })).toContain("tracking only");
  });
});
