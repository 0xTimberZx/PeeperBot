import { describe, it, expect } from "vitest";
import { hedgeTrade, hedgeStats, liqDistance, worstRun, thirds, gridCells, formatHedge, meanAbsMove, DEFAULT_HEDGE_PARAMS, type HedgeTrade } from "./hedge.js";

const flatPath = (n: number, price: number) => Array.from({ length: n }, () => ({ high: price, low: price }));
const trade = (over: Partial<HedgeTrade> = {}): HedgeTrade => ({
  time: 0,
  bet: "UP",
  won: true,
  entry: 100,
  exit: 100.5,
  path: flatPath(30, 100.2),
  ...over,
});

describe("liquidation distance", () => {
  it("is 1/L − maintenance, floored at half the initial margin", () => {
    expect(liqDistance(5)).toBeCloseTo(0.195, 10);
    expect(liqDistance(10)).toBeCloseTo(0.095, 10);
    expect(liqDistance(50)).toBeCloseTo(0.015, 10);
    expect(liqDistance(100)).toBeCloseTo(0.005, 10);
    expect(liqDistance(400)).toBeCloseTo(0.00125, 10); // 1/400 − 0.5% < 0 → floor
  });
});

describe("one hedged trade", () => {
  it("binary alone: +0.9 on a win, −1 on a loss", () => {
    expect(hedgeTrade(trade(), 0, 5).total).toBeCloseTo(0.9, 10);
    expect(hedgeTrade(trade({ won: false }), 0, 5).total).toBe(-1);
  });

  it("short against an UP call loses the move plus fees on both sides", () => {
    const r = hedgeTrade(trade(), 1, 10);
    // −0.5% on 1 stake of notional, minus 2 × 0.05%
    expect(r.perp).toBeCloseTo(-0.005 - 0.001, 10);
    expect(r.total).toBeCloseTo(0.9 - 0.006, 10);
    expect(r.liquidated).toBe(false);
  });

  it("long against a DOWN call is the mirror", () => {
    const r = hedgeTrade(trade({ bet: "DOWN", exit: 99, path: flatPath(30, 99.5) }), 2, 10);
    expect(r.perp).toBeCloseTo(2 * -0.01 - 2 * 2 * 0.0005, 10);
  });

  it("a short pays off when the UP call loses", () => {
    const r = hedgeTrade(trade({ won: false, exit: 99, path: flatPath(30, 99.5) }), 5, 10);
    expect(r.perp).toBeCloseTo(5 * 0.01 - 5 * 0.001, 10);
    expect(r.total).toBeCloseTo(-1 + 0.045, 10);
  });

  it("is liquidated when the path wicks past the distance, losing the margin even if price comes back", () => {
    // 100x: liq at +0.5%. A wick to 100.6 then back to 99 at expiry.
    const path = [{ high: 100.1, low: 99.9 }, { high: 100.6, low: 100 }, ...flatPath(28, 99)];
    const r = hedgeTrade(trade({ won: false, exit: 99, path }), 2, 100);
    expect(r.liquidated).toBe(true);
    expect(r.perp).toBeCloseTo(-2 / 100 - 2 * 0.0005, 10);
    // At 50x (liq +1.5%) the same path survives and the short wins.
    const s = hedgeTrade(trade({ won: false, exit: 99, path }), 2, 50);
    expect(s.liquidated).toBe(false);
    expect(s.perp).toBeCloseTo(2 * 0.01 - 2 * 0.001, 10);
  });

  it("checks the low for a long against a DOWN call", () => {
    const r = hedgeTrade(trade({ bet: "DOWN", path: [{ high: 100, low: 99.8 }] }), 1, 400);
    expect(r.liquidated).toBe(true); // −0.2% ≥ 0.125%
  });
});

describe("stats", () => {
  it("worst run of k consecutive values", () => {
    expect(worstRun([1, -1, -1, 2, -1, -1, -1], 3)).toBe(-3);
    expect(worstRun([1, -2], 10)).toBe(-1);
    expect(worstRun([], 10)).toBe(0);
  });

  it("summarizes a set of trades, and h = 0 removes no variance", () => {
    const ts = [trade(), trade({ won: false, exit: 99, path: flatPath(30, 99.5) }), trade()];
    const b = hedgeStats(ts, 0, 1);
    expect(b.n).toBe(3);
    expect(b.mean).toBeCloseTo((0.9 - 1 + 0.9) / 3, 10);
    expect(b.posShare).toBeCloseTo(2 / 3, 10);
    expect(b.worst).toBe(-1);
    expect(b.varCut).toBeCloseTo(0, 10);
    expect(b.ciLow).toBeLessThan(b.mean);
    const h = hedgeStats(ts, 5, 10);
    expect(h.perpMean).toBeLessThan(0);
    expect(h.varCut).toBeGreaterThan(0); // the short pays on the loser
    expect(h.liqRate).toBe(0);
  });

  it("splits into time thirds and builds the grid with h = 0 once", () => {
    const ts = [0, 10, 20, 50, 90].map((time) => ({ time }));
    expect(thirds(ts, 0, 90).map((t) => t.trades.length)).toEqual([3, 1, 1]);
    const g = gridCells([0, 1], [5, 10]);
    expect(g).toEqual([{ h: 0, L: 0 }, { h: 1, L: 5 }, { h: 1, L: 10 }]);
  });

  it("mean |move| and the report render", () => {
    expect(meanAbsMove([trade(), trade({ exit: 99 })])).toBeCloseTo(0.0075, 10);
    const out = formatHedge("BTCUSDT", [trade(), trade({ won: false, exit: 99 })], { from: 0, to: 1000 }, { params: DEFAULT_HEDGE_PARAMS });
    expect(out).toContain("binary alone");
    expect(out).toContain("h=5 @400x");
    expect(out).toContain("Mechanics");
  });
});
