import { describe, it, expect } from "vitest";
import { formatStreaks, streakAtRisk, streakHighlight, streakStats } from "./streaks.js";

const W = true, L = false;

describe("streakStats", () => {
  it("counts current, best, worst and average runs", () => {
    const s = streakStats([W, W, L, W, W, W, L, L, W]);
    expect(s).toMatchObject({ n: 9, wins: 6, current: { won: true, length: 1 }, bestWin: 3, worstLoss: 2 });
    expect(s.avgWin).toBeCloseTo((2 + 3 + 1) / 3);
    expect(s.avgLoss).toBeCloseTo((1 + 2) / 2);
    expect(s.finishedWinRuns).toEqual([2, 3]);
    expect(streakStats([]).current).toBeNull();
  });
});

describe("the about-to-break highlight", () => {
  // 10 finished winning runs of 1–2, then a run of `n` wins.
  const history = (n: number): boolean[] => [...Array.from({ length: 10 }, (_, i) => (i % 2 ? [W, W, L] : [W, L])).flat(), ...Array(n).fill(W)];

  it("shows only when the current win run beats 9 in 10 past ones", () => {
    expect(streakAtRisk(streakStats(history(2)))).toBe(false); // ties the usual length
    expect(streakAtRisk(streakStats(history(3)))).toBe(true);
    expect(streakAtRisk(streakStats([...history(3), L]))).toBe(false); // a losing run is never highlighted
    expect(streakAtRisk(streakStats([W, W, W, W, W]))).toBe(false); // too little history to judge
  });

  it("says the next call is no safer", () => {
    const h = streakHighlight(streakStats(history(4)))!;
    expect(h).toContain("4 winning calls in a row");
    expect(h).toContain("Don't size up");
    expect(h).not.toMatch(/core/i);
  });

  it("formats the /streak reply", () => {
    const t = formatStreaks(streakStats([W, W, L, W]), Date.parse("2026-11-20T00:00:00Z"));
    expect(t).toContain("4 settled calls since 2026-11-20");
    expect(t).toContain("Current: 1 win in a row");
    expect(t).toContain("Best winning streak: 2 · average: 1.5");
    expect(t).toContain("Longest losing run: 1");
    expect(formatStreaks(streakStats([]), null)).toContain("No settled calls yet");
  });
});
