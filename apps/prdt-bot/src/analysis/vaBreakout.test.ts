import { describe, it, expect } from "vitest";
import { volumeProfile, boundaryAt, vaTrades, vaBreakSignal, bucket, formatVa, DEFAULT_VA_PARAMS } from "./vaBreakout.js";
import type { Candle } from "../feed/binance.js";

const BAR = 300_000;
const bar = (openTime: number, low: number, high: number, close: number, volume = 1): Candle => ({
  openTime, open: close, high, low, close, volume, closeTime: openTime + BAR - 1,
});

describe("volume profile", () => {
  it("puts the POC where volume sits and wraps 70% around it", () => {
    const bars = [bar(0, 90, 110, 100, 1), ...Array.from({ length: 10 }, (_, i) => bar((i + 1) * BAR, 99, 101, 100, 10))];
    const p = volumeProfile(bars, 20, 0.7)!;
    expect(p.poc).toBeGreaterThan(98);
    expect(p.poc).toBeLessThan(102);
    expect(p.val).toBeGreaterThanOrEqual(90);
    expect(p.vah).toBeLessThanOrEqual(110);
    expect(p.vah - p.val).toBeLessThan(20);
  });
});

describe("session boundaries", () => {
  it("knows the four boundaries, DST included, and skips weekends for London/NY", () => {
    expect(boundaryAt(Date.parse("2026-01-14T00:00:00Z"))).toBe("asia");
    expect(boundaryAt(Date.parse("2026-01-14T08:00:00Z"))).toBe("london"); // GMT
    expect(boundaryAt(Date.parse("2026-07-15T07:00:00Z"))).toBe("london"); // BST
    expect(boundaryAt(Date.parse("2026-01-14T14:30:00Z"))).toBe("nyopen"); // EST
    expect(boundaryAt(Date.parse("2026-07-15T13:30:00Z"))).toBe("nyopen"); // EDT
    expect(boundaryAt(Date.parse("2026-01-14T21:00:00Z"))).toBe("nyclose");
    expect(boundaryAt(Date.parse("2026-01-17T14:30:00Z"))).toBeNull(); // Saturday
    expect(boundaryAt(Date.parse("2026-01-14T12:00:00Z"))).toBeNull();
  });
});

describe("value-area break trades", () => {
  // Range 16:00–20:00Z on Wed 14 Jan 2026 around 100, then a breakout at 20:00Z.
  const r = Date.parse("2026-01-14T16:00:00Z");
  const range = Array.from({ length: 48 }, (_, i) => bar(r + i * BAR, 99.5, 100.5, 100));
  const after = (closes: number[]) => closes.map((c, i) => bar(r + (48 + i) * BAR, Math.min(c, 100), Math.max(c, 100.5), c));

  it("enters on the first close above VAH and settles at the next boundary (NY close)", () => {
    // Breakout to 101 at 20:00Z, drifts up, settles at the 20:55 bar (21:00Z close) at 102.
    const closes = [101, ...Array.from({ length: 10 }, () => 101.5), 102, ...Array.from({ length: 60 }, () => 102)];
    const t = vaTrades([...range, ...after(closes)], DEFAULT_VA_PARAMS);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ side: "breakout", session: "nyclose", holdMin: 55, followWon: true, fadeWon: false });
    expect(t[0]!.follow30).toBe(true);
    expect(t[0]).toMatchObject({ fade15: false, fade30: false, fade60: false });
  });

  it("scores the fixed-hold fade on its own, with a flat settle as a loss for both sides", () => {
    // Breakdown to 99, back to 99.6 within 15m, then exactly flat at 99 by 60m.
    const closes = [99, 99.3, 99.5, 99.6, 99.6, 99.6, 99.6, ...Array.from({ length: 5 }, () => 99.2), 99, ...Array.from({ length: 60 }, () => 99)];
    const t = vaTrades([...range, ...after(closes)], DEFAULT_VA_PARAMS);
    expect(t[0]).toMatchObject({ side: "breakdown", fade15: true, fade30: true, fade60: false, follow60: false });
  });

  it("scores a failed breakdown as a FADE win, and formats the report", () => {
    const closes = [99, ...Array.from({ length: 70 }, () => 100.2)];
    const t = vaTrades([...range, ...after(closes)], DEFAULT_VA_PARAMS);
    expect(t[0]).toMatchObject({ side: "breakdown", followWon: false, fadeWon: true });
    expect(bucket(t.map((x) => x.fadeWon))).toMatchObject({ n: 1, wins: 1 });
    const text = formatVa("BTCUSDT", t, 0.526);
    expect(text).toContain("BREAKDOWN (close below VAL)");
    expect(text).toContain("fade 30m by third");
  });
});

describe("live value-area break signal", () => {
  const H4 = 4 * 3_600_000;
  // Previous 4h range: 48 bars around 100. Current range starts at H4.
  const prev = Array.from({ length: 48 }, (_, i) => bar(i * BAR, 99, 101, 100, 10));
  const at = (k: number, close: number) => bar(H4 + k * BAR, close - 0.1, close + 0.1, close);

  it("fires on the first close above VAH in the range, and only the first", () => {
    const cs = [...prev, at(0, 100), at(1, 102)];
    const s = vaBreakSignal(cs, H4 + 2 * BAR + 3000)!;
    expect(s).toMatchObject({ side: "breakout", close: 102, barClose: H4 + 2 * BAR - 1 });
    expect(s.profile.vah).toBeLessThan(102);
    // A second close above VAH in the same range is not a new setup.
    expect(vaBreakSignal([...cs, at(2, 103)], H4 + 3 * BAR + 3000)).toBeNull();
    // A breakdown is its own first.
    expect(vaBreakSignal([...cs, at(2, 97)], H4 + 3 * BAR + 3000)).toMatchObject({ side: "breakdown" });
  });

  it("ignores a still-forming bar, closes inside the value area, and an incomplete previous range", () => {
    expect(vaBreakSignal([...prev, at(0, 102)], H4 + 2 * 60_000)).toBeNull(); // bar not closed yet
    expect(vaBreakSignal([...prev, at(0, 100)], H4 + BAR + 3000)).toBeNull();
    expect(vaBreakSignal([...prev.slice(1), at(0, 102)], H4 + BAR + 3000)).toBeNull();
  });
});
