import { describe, it, expect } from "vitest";
import { roundsToBets, summarizeRounds, POOL_WALLET } from "./pancakeBursts.js";
import { burstSignals, runBurstGrid, bars5, isShort } from "./speedBursts.js";
import { decodeRound, decodeAggregate, encodeRoundsCalls, outcome, SEL_ROUNDS, type PredictionRound } from "../feed/pancakePrediction.js";
import type { Candle } from "../feed/binance.js";

const MIN = 60_000;
const T0 = Date.parse("2026-01-14T00:00:00Z");
const h64 = (n: number | bigint): string => BigInt(n).toString(16).padStart(64, "0");

const round = (i: number, lock: number, close: number, bull: number, bear: number, extra: Partial<PredictionRound> = {}): PredictionRound => ({
  epoch: i,
  startAt: T0 + i * 5 * MIN - 5 * MIN,
  lockAt: T0 + i * 5 * MIN,
  closeAt: T0 + i * 5 * MIN + 5 * MIN,
  lockPrice: lock,
  closePrice: close,
  oracleCalled: true,
  total: bull + bear,
  bull,
  bear,
  rewardBase: close > lock ? bull : close < lock ? bear : 0,
  ...extra,
});

describe("rounds(epoch) decoding", () => {
  it("reads the 14-word struct as checked against live logs", () => {
    // Values from epoch 133209 on the live contract (UP won; 3% fee).
    const w = [133209, 1798002132, 1798002432, 1798002733, 4693253663666n, 4696294000000n, 1n, 2n, 1, 14611538360459207n, 5193744594496032n, 9417793765963175n, 5193744594496032n, 14173192209645431n];
    const r = decodeRound("0x" + w.map(h64).join(""));
    expect(r).toMatchObject({ epoch: 133209, lockAt: 1798002432000, closeAt: 1798002733000, lockPrice: 46932.53663666, closePrice: 46962.94, oracleCalled: true });
    expect(r.bull + r.bear).toBeCloseTo(r.total, 15);
    expect(r.rewardBase).toBe(r.bull);
    expect(outcome(r)).toBe("UP");
  });
  it("decodes negative prices as signed and rejects short replies", () => {
    const w = Array<bigint | number>(14).fill(0);
    w[4] = BigInt.asUintN(256, -5n * 10n ** 8n);
    expect(decodeRound("0x" + w.map(h64).join("")).lockPrice).toBe(-5);
    expect(() => decodeRound("0x" + h64(1))).toThrow(/14 words/);
  });
  it("encodes one multicall item per epoch and reads results back", () => {
    const data = encodeRoundsCalls("0x" + "aa".repeat(20), [7, 8]);
    expect(data.slice(0, 10)).toBe("0xbce38bd7");
    expect(data.length).toBe(10 + 64 * (3 + 2 + 10));
    expect(data).toContain(SEL_ROUNDS.slice(2) + h64(8));
    const ret = (hex: string) => h64(1) + h64(64) + h64(hex.length / 2) + hex.padEnd(Math.ceil(hex.length / 64) * 64, "0");
    const a = h64(11) + h64(12);
    const failed = h64(0) + h64(64) + h64(0);
    const blob = "0x" + h64(32) + h64(2) + h64(64) + h64(64 + 32 * 5) + ret(a) + failed;
    expect(decodeAggregate(blob)).toEqual([a, null]);
  });
});

describe("outcome", () => {
  it("follows the contract's settled prices", () => {
    expect(outcome(round(1, 100, 101, 1, 1))).toBe("UP");
    expect(outcome(round(1, 100, 99, 1, 1))).toBe("DOWN");
    expect(outcome(round(1, 100, 100, 1, 1))).toBe("HOUSE");
    expect(outcome(round(1, 100, 101, 1, 1, { oracleCalled: false }))).toBe("VOID");
  });
});

describe("roundsToBets", () => {
  it("makes one entry per funded side, lost per the settled result, ties lose both, voids dropped", () => {
    const bets = roundsToBets([
      round(1, 100, 101, 0.01, 0.02), // UP won
      round(2, 100, 99, 0.01, 0), // DOWN won; only UP has money
      round(3, 100, 100, 0, 0.03), // tie
      round(4, 100, 101, 0.01, 0.01, { oracleCalled: false }), // cancelled
      round(5, 100, 101, 0, 0), // empty
    ]);
    expect(bets.map((b) => [b.direction, b.lost])).toEqual([
      ["UP", false],
      ["DOWN", true],
      ["UP", true],
      ["DOWN", true],
    ]);
    expect(bets.every((b) => b.wallet === POOL_WALLET && isShort(b) && b.strikeTime - b.createdAt === 5 * MIN)).toBe(true);
  });
  it("turns a run of losing DOWN pools into one all-mode signal 15m after the last", () => {
    const rounds = Array.from({ length: 6 }, (_, i) => round(i + 1, 100 + i, 101 + i, 0, 0.01)); // DOWN loses 6 times
    const sig = burstSignals(roundsToBets(rounds), { mode: "all", windowMs: 60 * MIN, minLosers: 5, quietMs: 15 * MIN });
    expect(sig).toEqual([{ time: rounds[5]!.lockAt + 15 * MIN, side: "DOWN", losers: 6 }]);
  });
});

describe("summarizeRounds", () => {
  it("counts funded rounds, ties, voids and payout agreement", () => {
    const s = summarizeRounds([round(1, 100, 101, 0.01, 0.02), round(2, 100, 100, 0, 0.03), round(3, 100, 101, 0, 0), round(4, 1, 2, 1, 1, { oracleCalled: false }), round(5, 100, 99, 0.5, 0.5, { rewardBase: 0.4 })]);
    expect(s).toMatchObject({ rounds: 5, funded: 4, void: 1, house: 1, payoutChecked: 2, payoutAgrees: 1, upPools: 2, downPools: 3 });
    expect(s.potMax).toBe(2);
  });
});

describe("runBurstGrid", () => {
  it("runs only the requested modes over the fixed W × N grid", () => {
    const c: Candle[] = Array.from({ length: 200 }, (_, i) => ({ openTime: T0 + i * 5 * MIN, open: 100, high: 100, low: 100, close: 100 + (i % 2), volume: 1, closeTime: T0 + (i + 1) * 5 * MIN - 1 }));
    const cells = runBurstGrid([], bars5(c), T0, T0 + 1000 * MIN, 0.526, ["all"]);
    expect(cells.map((x) => `${x.mode}:${x.windowMin}:${x.minLosers}`)).toEqual(["all:60:5", "all:60:10", "all:60:20", "all:120:5", "all:120:10", "all:120:20"]);
    expect(cells.every((x) => x.signals === 0)).toBe(true);
  });
});
