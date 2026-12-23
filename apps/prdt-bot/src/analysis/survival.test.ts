import { describe, it, expect } from "vitest";
import { calibration, nextSessionOpen, normCdf, perMinuteVol, survivalGauge, touched } from "./survival.js";
import type { Candle } from "../feed/binance.js";

const MIN = 60_000;
const bar = (t: number, close: number, high = close, low = close): Candle => ({ openTime: t, open: close, high, low, close, volume: 1, closeTime: t + MIN - 1 });

describe("survival maths", () => {
  it("normCdf is the standard normal CDF", () => {
    expect(normCdf(0)).toBeCloseTo(0.5, 6);
    expect(normCdf(1.96)).toBeCloseTo(0.975, 3);
    expect(normCdf(-1)).toBeCloseTo(0.1587, 3);
  });

  it("finds the next major session open, skipping weekends for London and New York", () => {
    expect(nextSessionOpen(Date.parse("2026-12-23T05:00:00Z"))).toEqual({ session: "london", at: Date.parse("2026-12-23T08:00:00Z") });
    expect(nextSessionOpen(Date.parse("2026-12-23T09:00:00Z"))).toEqual({ session: "nyopen", at: Date.parse("2026-12-23T14:30:00Z") });
    expect(nextSessionOpen(Date.parse("2026-12-23T20:00:00Z"))).toEqual({ session: "asia", at: Date.parse("2026-12-24T00:00:00Z") });
    // Saturday 01:00: next is Sunday's Asia open, not a weekend London/NY open.
    expect(nextSessionOpen(Date.parse("2026-12-26T01:00:00Z"))!.session).toBe("asia");
  });

  it("reads volatility from 1m bars and gives a lower survival the closer the level", () => {
    const bars = Array.from({ length: 200 }, (_, i) => bar(i * MIN, 100_000 * (1 + (i % 2 ? 0.001 : -0.001))));
    const sigma = perMinuteVol(bars)!;
    expect(sigma).toBeGreaterThan(0.0015);
    expect(perMinuteVol(bars.slice(0, 30))).toBeNull();
    const now = Date.parse("2026-12-23T05:00:00Z");
    const far = survivalGauge({ price: 100_000, liq: 90_000, sigmaPerMin: 0.0005, now })!;
    const near = survivalGauge({ price: 100_000, liq: 99_500, sigmaPerMin: 0.0005, now })!;
    expect(far.survival).toBeGreaterThan(0.95);
    expect(near.survival).toBeLessThan(far.survival);
    expect(near.until).toBe(Date.parse("2026-12-23T09:00:00Z"));
  });

  it("checks whether a level was touched, and scores calibration", () => {
    const bars = [bar(0, 100, 101, 99), bar(MIN, 100, 100, 97)];
    expect(touched("LONG", 98, bars, 0, 2 * MIN)).toBe(true);
    expect(touched("SHORT", 102, bars, 0, 2 * MIN)).toBe(false);
    expect(touched("LONG", 98, bars, 5 * MIN, 6 * MIN)).toBeNull();
    const c = calibration([{ survival: 0.9, survived: true }, { survival: 0.9, survived: false }, { survival: 0.3, survived: false }]);
    expect(c.n).toBe(3);
    expect(c.buckets.find((b) => b.label === "85–95%")).toMatchObject({ n: 2, actual: 0.5 });
    expect(c.brier).toBeCloseTo((0.01 + 0.81 + 0.09) / 3, 6);
  });
});
