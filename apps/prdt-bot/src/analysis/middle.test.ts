import { describe, it, expect } from "vitest";
import {
  buildPairs,
  secondLeg,
  scorePair,
  cellStats,
  meanCI,
  wilson,
  noiseCell,
  clockCalls,
  thirdsOf,
  formatMiddle,
  USER_PAYOUTS,
  type Pair,
} from "./middle.js";

const MIN = 60_000;
const pair = (over: Partial<Pair> = {}): Pair => ({
  time: 0,
  bet: "UP",
  entry: 100,
  settle: 100.1,
  path: Array.from({ length: 15 }, () => 100),
  ...over,
});
const withPath = (closes: number[], over: Partial<Pair> = {}): Pair => pair({ path: [...closes, ...Array.from({ length: 15 - closes.length }, () => closes[closes.length - 1]!)], ...over });

describe("buildPairs", () => {
  it("reads entry, the first 15 minutes and the 30m settle from minute closes", () => {
    const closeAt = new Map<number, number>();
    for (let m = 0; m <= 30; m++) closeAt.set(10 * MIN + m * MIN, 100 + m);
    const { pairs, skipped } = buildPairs(closeAt, [{ time: 10 * MIN, bet: "UP" }]);
    expect(skipped).toBe(0);
    expect(pairs[0]!.entry).toBe(100);
    expect(pairs[0]!.path[0]).toBe(101);
    expect(pairs[0]!.path).toHaveLength(15);
    expect(pairs[0]!.settle).toBe(130);
  });

  it("skips a call with a missing bar", () => {
    const closeAt = new Map<number, number>();
    for (let m = 0; m <= 30; m++) if (m !== 7) closeAt.set(m * MIN, 100);
    expect(buildPairs(closeAt, [{ time: 0, bet: "UP" }]).skipped).toBe(1);
  });
});

describe("second leg", () => {
  it("middle: an UP first bet gets a DOWN at the first close ≥ g above entry, within k", () => {
    const p = withPath([100.05, 100.2, 100.3]);
    expect(secondLeg(p, 5, 0.0015)).toEqual({ minute: 2, bet: "DOWN", strike: 100.2 });
    expect(secondLeg(p, 1, 0.0015)).toBeNull();
    expect(secondLeg(p, 5, 0.004)).toBeNull();
  });

  it("middle: a DOWN first bet gets an UP after a fall", () => {
    const p = withPath([99.9, 99.8], { bet: "DOWN" });
    expect(secondLeg(p, 5, 0.001)).toEqual({ minute: 1, bet: "UP", strike: 99.9 });
  });

  it("dip sandwich: same-way bet after an adverse move", () => {
    const p = withPath([99.85, 99.7]);
    expect(secondLeg(p, 15, 0.002, "dip")).toEqual({ minute: 2, bet: "UP", strike: 99.7 });
    expect(secondLeg(p, 15, 0.002, "middle")).toBeNull();
  });
});

describe("scoring", () => {
  const leg = { minute: 2, bet: "DOWN" as const, strike: 100.2 };
  it("settle inside the band: both win", () => {
    const r = scorePair(pair({ settle: 100.1 }), leg, USER_PAYOUTS);
    expect(r.outcome).toBe("both");
    expect(r.total).toBeCloseTo(0.85 + 0.757, 10);
  });
  it("above the band: only the first; at the second strike the second is flat = lost", () => {
    expect(scorePair(pair({ settle: 100.5 }), leg, USER_PAYOUTS).outcome).toBe("first");
    const flat = scorePair(pair({ settle: 100.2 }), leg, USER_PAYOUTS);
    expect(flat.outcome).toBe("first");
    expect(flat.total).toBeCloseTo(0.85 - 1, 10);
  });
  it("at or below entry: only the second", () => {
    const r = scorePair(pair({ settle: 100 }), leg, USER_PAYOUTS);
    expect(r.outcome).toBe("second");
    expect(r.total).toBeCloseTo(-1 + 0.757, 10);
  });
  it("half stake on the second leg", () => {
    expect(scorePair(pair({ settle: 99 }), leg, { ...USER_PAYOUTS, s2: 0.5 }).second).toBeCloseTo(0.5 * 0.757, 10);
  });
  it("no second leg: first alone", () => {
    expect(scorePair(pair({ settle: 99 }), null, USER_PAYOUTS)).toMatchObject({ total: -1, second: 0, outcome: "none" });
  });
  it("second leg settling on another price", () => {
    expect(scorePair(pair({ settle: 100.1 }), leg, USER_PAYOUTS, 100.3).outcome).toBe("first");
  });
});

describe("cell stats", () => {
  it("Δ per call is the second leg's P&L over all calls", () => {
    const ps = [
      withPath([100.2], { settle: 100.1 }), // both win
      withPath([100.2], { settle: 100.5 }), // only first
      withPath([100], { settle: 99 }), // no trigger, first loses
    ];
    const c = cellStats(ps, 5, 0.0015, USER_PAYOUTS);
    expect(c.triggers).toBe(2);
    expect(c.both).toBe(1);
    expect(c.onlyFirst).toBe(1);
    expect(c.secondWins).toBe(1);
    expect(c.delta.mean).toBeCloseTo((0.757 - 1 + 0) / 3, 10);
    expect(c.pair.mean - c.firstAlone.mean).toBeCloseTo(c.delta.mean, 10);
    expect(c.trigFirst.mean).toBeCloseTo(0.85, 10);
  });
});

describe("helpers", () => {
  it("meanCI", () => {
    const m = meanCI([1, -1, 1, -1]);
    expect(m.mean).toBe(0);
    expect(m.hi).toBeCloseTo(-m.lo, 10);
  });
  it("wilson brackets the rate", () => {
    const w = wilson(60, 100);
    expect(w.lo).toBeLessThan(0.6);
    expect(w.hi).toBeGreaterThan(0.6);
    expect(w.lo).toBeCloseTo(0.502, 2);
    expect(w.hi).toBeCloseTo(0.691, 2);
  });
  it("noise 0 matches exact scoring; large noise shrinks 'both'", () => {
    const ps = [withPath([100.2], { settle: 100.1 })];
    expect(noiseCell(ps, 5, 0.0015, USER_PAYOUTS, 0).bothRate).toBe(1);
    expect(noiseCell(ps, 5, 0.0015, USER_PAYOUTS, 0.01).bothRate).toBeLessThan(0.7);
  });
  it("an adverse gap narrows the band: a settle just under the DOWN strike stops winning both", () => {
    const ps = [withPath([100.2], { settle: 100.15 })];
    const c = noiseCell(ps, 5, 0.0015, USER_PAYOUTS, 0.001, "adverse");
    expect(c.bothRate).toBe(0);
    expect(c.retained).toBe(0);
    expect(noiseCell(ps, 5, 0.0015, USER_PAYOUTS, 0.0002, "adverse").retained).toBe(1);
  });
  it("clock calls on :00 and :30", () => {
    const c = clockCalls(10 * MIN, 95 * MIN, "UP");
    expect(c.map((x) => x.time / MIN)).toEqual([30, 60, 90]);
  });
  it("thirds", () => {
    expect(thirdsOf([{ time: 0 }, { time: 5 }, { time: 9 }], 0, 9).map((t) => t.length)).toEqual([1, 1, 1]);
  });
  it("formats", () => {
    const s = formatMiddle([withPath([100.2], { settle: 100.1 }), withPath([100], { settle: 99 })], { label: "T", from: 0, to: 1, skipped: 0, refPrice: 100 });
    expect(s).toContain("Middle");
    expect(s).toContain("dip sandwich");
  });
});
