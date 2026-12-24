import { describe, it, expect } from "vitest";
import { binSplit, classifyLog, entryPocDistance, fixedProfile, median, mulberry32, poc, quantile, shareAtOrBelow } from "./pocCheck.js";
import type { Candle } from "../feed/binance.js";

const bar = (t: number, low: number, high: number, volume: number, open = low): Candle => ({ openTime: t, open, high, low, close: high, volume, closeTime: t + 59_999 });

describe("fixedProfile", () => {
  it("spreads a bar's volume evenly over the bins it spans", () => {
    const p = fixedProfile([bar(0, 100, 120, 10)], 10);
    expect(p.get(10)).toBeCloseTo(5);
    expect(p.get(11)).toBeCloseTo(5);
    expect(p.get(12) ?? 0).toBe(0); // 120 is the edge: zero overlap
  });
  it("puts a flat or in-bin bar into one bin", () => {
    const p = fixedProfile([bar(0, 105, 105, 3), bar(1, 101, 109, 2)], 10);
    expect(p.get(10)).toBe(5);
  });
  it("splits partial overlaps by length", () => {
    const p = fixedProfile([bar(0, 95, 115, 20)], 10);
    expect(p.get(9)).toBeCloseTo(5);
    expect(p.get(10)).toBeCloseTo(10);
    expect(p.get(11)).toBeCloseTo(5);
  });
  it("ignores zero-volume bars", () => {
    expect(fixedProfile([bar(0, 100, 200, 0)], 10).size).toBe(0);
  });
});

describe("poc", () => {
  it("finds the heaviest bin and its midpoint", () => {
    const p = poc(fixedProfile([bar(0, 100, 110, 1), bar(1, 120, 120, 5)], 10), 10)!;
    expect(p.bin).toBe(12);
    expect(p.price).toBe(125);
    expect(p.total).toBe(6);
  });
  it("breaks ties toward the lower bin and returns null with no volume", () => {
    expect(poc(new Map([[3, 1], [2, 1]]), 10)!.bin).toBe(2);
    expect(poc(new Map(), 10)).toBeNull();
  });
});

describe("binSplit", () => {
  it("splits a bin's volume by bar open time", () => {
    const bars = [bar(0, 100, 100, 2), bar(10, 105, 105, 3), bar(20, 200, 200, 9)];
    expect(binSplit(bars, 10, 10, 10)).toEqual({ before: 2, after: 3 });
  });
});

describe("stats", () => {
  it("median / share / quantile", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(shareAtOrBelow([1, 2, 3, 4], 2)).toBe(0.5);
    expect(quantile([1, 2, 3, 4, 5], 0.5)).toBe(3);
  });
  it("mulberry32 is deterministic and in [0,1)", () => {
    const a = mulberry32(7);
    const b = mulberry32(7);
    for (let i = 0; i < 100; i++) {
      const x = a();
      expect(x).toBe(b());
      expect(x >= 0 && x < 1).toBe(true);
    }
  });
});

describe("entryPocDistance", () => {
  const step = 300_000;
  const bars = [bar(0, 100, 100, 9), bar(step, 150, 150, 1), bar(2 * step, 160, 160, 1, 163)];
  it("measures entry open vs POC of the prior bars", () => {
    expect(entryPocDistance(bars, 2, 2, 10, step)).toBe(58); // POC bin 10 mid 105; entry 163
  });
  it("rejects incomplete windows and gaps", () => {
    expect(entryPocDistance(bars, 1, 2, 10, step)).toBeNull();
    const gap = [bars[0]!, { ...bars[1]!, openTime: 2 * step }, { ...bars[2]!, openTime: 3 * step }];
    expect(entryPocDistance(gap, 2, 2, 10, step)).toBeNull();
  });
});

describe("classifyLog", () => {
  it("decodes ERC20 Transfer and flags swaps", () => {
    const t = classifyLog(
      {
        address: "0xAF88d065e77c8cC2239327C5EDb3A432268e5831",
        topics: [
          "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
          "0x000000000000000000000000" + "11".repeat(20),
          "0x000000000000000000000000" + "22".repeat(20),
        ],
        data: "0x" + (3_000_000).toString(16).padStart(64, "0"),
      },
      0
    );
    expect(t.event).toMatch(/Transfer/);
    expect(t.isSwap).toBe(false);
    expect(t.transfer).toEqual({ from: "0x" + "11".repeat(20), to: "0x" + "22".repeat(20), amount: 3_000_000n });
    const s = classifyLog({ address: "0xpool", topics: ["0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67"], data: "0x" }, 1);
    expect(s.isSwap).toBe(true);
    expect(classifyLog({ address: "0xx", topics: ["0xabc"], data: "0x" }, 2).event).toBe("unknown topic0 0xabc");
  });
});
