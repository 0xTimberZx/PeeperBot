import { describe, it, expect } from "vitest";
import {
  analyzePostExpiry,
  buildBaseline,
  floorToClose,
  formatPostExpiry,
  inUsOpen,
  meanCi,
  nearFunding,
  onHalfHour,
  parseAlertLog,
  slotOf,
  tracePaths,
  wilson,
} from "./postExpiry.js";
import type { Candle } from "../feed/binance.js";

const BAR = 300_000;
const T0 = Date.parse("2026-01-14T00:00:00Z");
const series = (closes: number[], start = T0): Candle[] =>
  closes.map((close, i) => ({ openTime: start + i * BAR, open: close, high: close, low: close, close, volume: 1, closeTime: start + (i + 1) * BAR - 1 }));

describe("tracePaths", () => {
  it("measures the bet and the after-settle moves in the bet's direction", () => {
    // bar 0 closes at 100 (entry), bar 6 settles at 99 (lost UP bet), then +2% in 30m, +3% at 60m.
    const closes = [100, 100, 100, 100, 100, 100, 99, 99.5, 99.5, 99.5, 100, 100.98, 100.98, 100.98, 100.98, 100.98, 101.97, 101.97, 101.97];
    const c = series(closes);
    const { paths, skipped } = tracePaths([{ time: c[0]!.closeTime, bet: "UP" }], c);
    expect(skipped).toBe(0);
    const p = paths[0]!;
    expect(p.won).toBe(false);
    expect(p.before).toBeCloseTo(-0.01, 6);
    expect(p.after15).toBeCloseTo(99.5 / 99 - 1, 6);
    expect(p.after30).toBeCloseTo(100.98 / 99 - 1, 6);
    expect(p.after60).toBeCloseTo(101.97 / 99 - 1, 6);
    expect(p.won60).toBe(true); // 101.97 > 100
    expect(p.settleTime).toBe(T0 + 7 * BAR);
  });

  it("flips sign for a DOWN bet, takes the alert price as entry, and accepts a boundary timestamp", () => {
    const c = series(Array.from({ length: 20 }, (_, i) => 100 - i * 0.1));
    const { paths } = tracePaths([{ time: T0 + BAR, bet: "DOWN", entry: 101 }], c);
    expect(paths[0]!.before).toBeCloseTo(-(c[6]!.close / 101 - 1), 9);
    expect(paths[0]!.won).toBe(true);
    expect(paths[0]!.after30).toBeGreaterThan(0);
  });

  it("skips calls whose path runs off the data", () => {
    const c = series(Array.from({ length: 10 }, () => 100));
    expect(tracePaths([{ time: c[0]!.closeTime, bet: "UP" }], c).skipped).toBe(1);
  });
});

describe("statistics", () => {
  it("wilson matches the known interval", () => {
    const r = wilson(56, 100);
    expect(r.lo).toBeCloseTo(0.4622, 3);
    expect(r.hi).toBeCloseTo(0.6532, 3);
  });
  it("meanCi", () => {
    const m = meanCi([1, 2, 3, 4]);
    expect(m.mean).toBe(2.5);
    expect(m.ci).toBeCloseTo((1.96 * Math.sqrt(5 / 3)) / 2, 9);
  });
});

describe("baseline and clock", () => {
  it("groups windows by the settle's minute of day", () => {
    const c = series(Array.from({ length: 600 }, (_, i) => 100 + (i % 2)));
    const b = buildBaseline(c);
    expect(b.bySlot.size).toBe(288);
    expect([...b.bySlot.values()].every((s) => s.n >= 1)).toBe(true);
  });
  it("clock buckets", () => {
    expect(onHalfHour(Date.parse("2026-01-14T13:30:00Z"))).toBe(true);
    expect(onHalfHour(Date.parse("2026-01-14T13:35:00Z"))).toBe(false);
    expect(nearFunding(Date.parse("2026-01-14T07:45:00Z"))).toBe(true);
    expect(nearFunding(Date.parse("2026-01-14T00:00:00Z"))).toBe(true);
    expect(nearFunding(Date.parse("2026-01-14T23:35:00Z"))).toBe(true);
    expect(nearFunding(Date.parse("2026-01-14T08:05:00Z"))).toBe(false);
    expect(inUsOpen(Date.parse("2026-01-14T14:30:00Z"))).toBe(true);
    expect(inUsOpen(Date.parse("2026-01-14T14:35:00Z"))).toBe(false);
    expect(slotOf(Date.parse("2026-01-14T01:05:00Z"))).toBe(65);
  });
});

describe("analyzePostExpiry", () => {
  it("runs end to end and formats", () => {
    let x = 100;
    let s = 7;
    const closes = Array.from({ length: 3000 }, () => {
      s = (s * 16807) % 2147483647;
      x *= 1 + ((s / 2147483647) - 0.5) * 0.004;
      return x;
    });
    const c = series(closes);
    const calls = Array.from({ length: 40 }, (_, k) => ({ time: c[50 + k * 60]!.closeTime, bet: "UP" as const }));
    const r = analyzePostExpiry(calls, c, 1.9);
    expect(r.n).toBe(40);
    expect(r.lost.n + r.won.n).toBe(40);
    expect(r.hold60.lostThenWon).toBeLessThanOrEqual(r.lost.n);
    expect(r.clock).toHaveLength(6);
    const txt = formatPostExpiry("test", r, { breakeven: 1 / 1.9 });
    expect(txt).toContain("after a LOST call");
    expect(txt).toContain("60m bet");
  });
});

describe("parseAlertLog", () => {
  const log = [
    "2026-11-10T08:18:28.1766817Z 🔔 PeeperBot SIGNAL (dry-run)",
    "2026-11-10T08:18:28.1768217Z BTCUSDT · 30m · UP @ 0",
    "2026-11-10T08:18:28.1770011Z TEST — this is what a fade alert looks like.",
    "2026-11-10T15:55:03.3410229Z 🔔 PeeperBot SIGNAL (dry-run)",
    "2026-11-10T15:55:03.3410685Z BTCUSDT · 30m · UP @ 73173.4",
    "2026-11-10T15:55:03.3411004Z confidence 56% · fade-watch",
    "2026-12-22T16:35:03.6085809Z 🔔 BTC — bet UP, 30 min @ 45,506",
    "2026-12-22T16:35:03.7000000Z Enter now · settles ~17:05 UTC",
    "2026-12-22T16:35:04.6085809Z 🔔 BTC — bet UP, 30 min @ 45,507",
    "2026-12-22T18:00:03.0000000Z 🔔 ETH — bet UP, 30 min @ 1,551",
    "2026-12-22T18:00:03.1000000Z 🧪 TEST — nothing is live, don't bet on this.",
  ].join("\n");
  it("reads both formats, drops tests and merges duplicates", () => {
    const a = parseAlertLog(log);
    expect(a).toHaveLength(2);
    expect(a[0]).toMatchObject({ symbol: "BTCUSDT", bet: "UP", entry: 73173.4, time: Date.parse("2026-11-10T15:55:00Z") });
    expect(a[1]).toMatchObject({ symbol: "BTCUSDT", entry: 45506, time: Date.parse("2026-12-22T16:35:00Z") });
  });
  it("floors to the 5m close", () => {
    expect(floorToClose(Date.parse("2026-12-22T16:36:59Z"))).toBe(Date.parse("2026-12-22T16:35:00Z"));
  });
});
