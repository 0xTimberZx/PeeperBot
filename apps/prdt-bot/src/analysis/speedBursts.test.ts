import { describe, it, expect } from "vitest";
import { scoreBets, burstSignals, activeBursts, bars5, betResult, moveBefore, burstTrades, evaluateCell, slices, isShort, type BurstBet, type ScoredBet, type BurstParams } from "./speedBursts.js";
import { decodeCreated, decodeResolved, decodeCollateralResults, encodeCollateralCalls, isStableBet, USDC, TOPIC_CREATED } from "../feed/speedMarkets.js";
import type { Candle } from "../feed/binance.js";

const MIN = 60_000;
const BAR = 5 * MIN;
const T0 = Date.parse("2026-01-14T00:00:00Z");
const c = (openTime: number, close: number, open = close, ms = MIN): Candle => ({ openTime, open, high: Math.max(open, close), low: Math.min(open, close), close, volume: 1, closeTime: openTime + ms - 1 });
const bet = (createdAt: number, direction: "UP" | "DOWN", wallet = 1, mins = 5, strike = 100): BurstBet => ({ createdAt, strikeTime: createdAt + mins * MIN, strikePrice: strike, direction, wallet });

describe("on-chain decoding", () => {
  it("decodes MarketCreated and MarketResolved data words", () => {
    const w = (hex: string) => hex.padStart(64, "0");
    const asset = Buffer.from("BTC").toString("hex").padEnd(64, "0");
    const neg = (BigInt.asUintN(256, -5n)).toString(16); // a negative int64 sign-extended
    const data = "0x" + w("aa".repeat(20)) + w("bb".repeat(20)) + asset + w((1_768_348_800).toString(16)) + w((9_500_000_000_000n).toString(16)) + w("1") + w((5_000_000).toString(16));
    const d = decodeCreated({ topics: [TOPIC_CREATED], data, blockNumber: "0x10" });
    expect(d).toMatchObject({ market: "0x" + "aa".repeat(20), wallet: "0x" + "bb".repeat(20), asset: "BTC", strikeTime: 1_768_348_800_000, strikePrice: 95_000, direction: "DOWN", buyin: 5_000_000, block: 16 });
    const d2 = decodeCreated({ topics: [TOPIC_CREATED], data: data.slice(0, 2 + 4 * 64) + neg + data.slice(2 + 5 * 64), blockNumber: "0x1" });
    expect(d2.strikePrice).toBeCloseTo(-5e-8);
    const r = decodeResolved({ topics: [], data: "0x" + w("cc".repeat(20)) + w("0") + w("1"), blockNumber: "0x1" });
    expect(r).toEqual({ market: "0x" + "cc".repeat(20), result: 0, userWon: true });
  });
});

describe("collateral lookup", () => {
  it("keeps USDC and USDT bets, drops other collateral and bets not looked up", () => {
    const usdt = "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9";
    const over = "0x5829d6fe7528bc8e92c4e81cc8f20a528820b51a";
    expect([USDC, usdt, null, over, undefined].map((collateral) => isStableBet({ collateral }))).toEqual([true, true, true, false, false]);
  });
  it("encodes one 4-word item per market and reads address or null back", () => {
    const h = (n: number) => n.toString(16).padStart(64, "0");
    const data = encodeCollateralCalls(["0x" + "aa".repeat(20), "0x" + "bb".repeat(20)]);
    expect(data.length).toBe(10 + 64 * (3 + 2 + 8));
    expect(data.slice(10 + 64 * 3, 10 + 64 * 5)).toBe(h(64) + h(64 + 128));
    const ok = h(1) + h(64) + h(32) + "cc".repeat(20).padStart(64, "0");
    const bad = h(0) + h(64) + h(0);
    expect(decodeCollateralResults("0x" + h(32) + h(2) + h(64) + h(64 + 128) + ok + bad)).toEqual(["0x" + "cc".repeat(20), null]);
  });
});

describe("scoring bets from the price feed", () => {
  it("uses the open of the minute nearest expiry; flat is a loss for the bettor", () => {
    const candles = [c(T0 + 5 * MIN, 101, 100)]; // open 100 at expiry minute
    const s = scoreBets([bet(T0, "UP"), bet(T0, "DOWN"), bet(T0, "UP", 1, 5, 99), bet(T0, "UP", 1, 7)], candles);
    expect(s.map((x) => x.lost)).toEqual([true, true, false, null]);
  });
  it("short means expiry within 15 minutes of creation", () => {
    expect(isShort(bet(T0, "UP", 1, 15))).toBe(true);
    expect(isShort(bet(T0, "UP", 1, 16))).toBe(false);
  });
});

const lost = (b: BurstBet, l = true): ScoredBet => ({ ...b, lost: l });
const P = (mode: "all" | "wallet", minLosers: number, windowMin = 60): BurstParams => ({ mode, minLosers, windowMs: windowMin * MIN, quietMs: 15 * MIN });

describe("burst signals", () => {
  // Five losing DOWN bets 5 min apart from five wallets, then silence.
  const run = Array.from({ length: 5 }, (_, i) => lost(bet(T0 + i * 5 * MIN, "DOWN", i)));
  it("fires once, 15 min after the last same-side bet, when ≥ N losers settled in W", () => {
    const s = burstSignals(run, P("all", 5));
    expect(s).toEqual([{ time: T0 + 20 * MIN + 15 * MIN, side: "DOWN", losers: 5 }]);
  });
  it("does not fire below N, nor per wallet when losses are spread over wallets", () => {
    expect(burstSignals(run, P("all", 6))).toEqual([]);
    expect(burstSignals(run, P("wallet", 5))).toEqual([]);
  });
  it("per-wallet mode counts one wallet's own run", () => {
    const one = run.map((b) => ({ ...b, wallet: 7 }));
    expect(burstSignals(one, P("wallet", 5))).toHaveLength(1);
  });
  it("winning bets, long-expiry bets and the other side do not count", () => {
    const mixed = [...run.slice(0, 4), lost(bet(T0 + 20 * MIN, "DOWN", 9), false)];
    expect(burstSignals(mixed, P("all", 5))).toEqual([]);
    const long = run.map((b) => lost({ ...b, strikeTime: b.createdAt + 30 * MIN }));
    expect(burstSignals(long, P("all", 5))).toEqual([]);
    const other = [...run, lost(bet(T0 + 30 * MIN, "UP", 3))];
    expect(burstSignals(other, P("all", 5)).map((s) => s.side)).toEqual(["DOWN"]);
  });
  it("a new same-side bet inside the quiet period extends the run", () => {
    const ext = [...run, lost(bet(T0 + 30 * MIN, "DOWN", 9), false)];
    const s = burstSignals(ext, P("all", 5));
    expect(s.map((x) => x.time)).toEqual([T0 + 45 * MIN]);
  });
  it("rounds a mid-minute expiry to the nearest minute", () => {
    const candles = [c(T0 + 5 * MIN, 0, 101), c(T0 + 6 * MIN, 0, 99)];
    const at = (s: number) => scoreBets([{ ...bet(T0, "UP"), strikeTime: T0 + 5 * MIN + s * 1000 }], candles)[0]!.lost;
    expect([at(20), at(40)]).toEqual([false, true]);
  });
  it("marks the span while N losers sit inside W as an active burst", () => {
    expect(activeBursts(run, P("all", 5))).toEqual([[T0 + 25 * MIN, T0 + 65 * MIN]]);
    expect(activeBursts(run, P("wallet", 5))).toEqual([]);
  });
  it("losers must settle inside the window", () => {
    expect(burstSignals(run, P("all", 5, 15))).toEqual([]);
  });
});

describe("trades and control", () => {
  // 5m closes: flat at 100 for a day, a ramp, then flat.
  const N = 288 * 2;
  const closes = Array.from({ length: N }, (_, i) => 100 + (i % 24 < 12 ? (i % 24) * 0.1 : (24 - (i % 24)) * 0.1));
  const candles = closes.map((p, i) => c(T0 + i * BAR, p, p, BAR));
  const b = bars5(candles);
  it("scores the 5m close at entry against the close H later; flat loses", () => {
    const E = T0 + 1 * BAR; // close of bar 0 = 100
    expect(betResult(b, "UP", E, 30)).toBe(true); // 100 → 100.6
    expect(betResult(b, "DOWN", E, 30)).toBe(false);
    expect(betResult(b, "UP", E, 120)).toBe(false); // 100 → 100 (bar 24) flat
    expect(betResult(b, "UP", T0 + 10 * 86_400_000, 30)).toBeNull();
    expect(moveBefore(b, T0 + 7 * BAR, 30 * MIN)).toBeCloseTo(100.6 / 100 - 1);
  });
  it("enters at the 5m close at or after the signal and finds matched controls away from signals", () => {
    const sig = { time: T0 + 12 * 60 * MIN + 2 * MIN, side: "DOWN" as const, losers: 5 };
    const [t] = burstTrades([sig], b, 60 * MIN, [30, 60, 120], 5);
    expect(t!.entry).toBe(T0 + 12 * 60 * MIN + 5 * MIN);
    expect(t!.control[30]!.length).toBe(5);
    expect(t!.move).not.toBeNull();
    const [none] = burstTrades([sig], b, 60 * MIN, [30], 5, [[0, T0 + 100 * 86_400_000]]);
    expect(none!.control[30]).toEqual([]);
  });
  it("splits by calendar and flags a pass only when every slice clears breakeven at the floor", () => {
    const start = T0;
    const end = T0 + 6 * BAR;
    const ts = Array.from({ length: 6 }, (_, i) => ({ entry: T0 + i * BAR }));
    expect(slices(ts, start, end, 3).map((x) => x.length)).toEqual([2, 2, 2]);
    const trades = Array.from({ length: 600 }, (_, i) => ({ signal: { time: 0, side: "UP" as const, losers: 5 }, entry: T0 + i * MIN, move: 0, won: { 30: i % 10 < 8 }, control: { 30: [false] } }));
    const r = evaluateCell(trades, P("all", 5), T0, T0 + 600 * MIN, 1 / 1.9, [30]);
    expect(r.rows.find((x) => x.side === "UP")!.passes).toBe(true);
    expect(r.rows.find((x) => x.side === "DOWN")!.passes).toBe(false);
  });
});
