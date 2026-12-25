import { describe, expect, it } from "vitest";
import { formatPaper, paperBets, paperLine, settlePaper, weekOf, GATE_MIN, PAPER_HORIZON_MS } from "./speedPaper.js";

const T = Date.UTC(2026, 11, 20, 12); // a Sunday

describe("speed paper bot", () => {
  it("makes one with and one against bet per alert, 30m", () => {
    const [w, a] = paperBets({ asset: "BTC", side: "DOWN", trigger: "settled", at: T, entry: 100 });
    expect([w!.rule, w!.side, a!.rule, a!.side]).toEqual(["with", "DOWN", "against", "UP"]);
    expect(w!.expiry - T).toBe(PAPER_HORIZON_MS);
  });
  it("settles on price, flat loses", () => {
    const [w, a] = paperBets({ asset: "BTC", side: "UP", trigger: "running", at: T, entry: 100 });
    expect(settlePaper(w!, 101).won).toBe(true);
    expect(settlePaper(a!, 101).won).toBe(false);
    expect(settlePaper(w!, 100).won).toBe(false);
    expect(settlePaper(a!, 100).won).toBe(false);
  });
  it("gate needs 50+ and the floor above 56.8% (1.76x)", () => {
    const mk = (n: number, wins: number) => Array.from({ length: n }, (_, i) => ({ ...paperBets({ asset: "BTC", side: "UP", trigger: "settled", at: T + i, entry: 1 })[0]!, won: i < wins }));
    expect(paperLine(mk(40, 36)).gate).toBe(false); // too few
    expect(paperLine(mk(GATE_MIN, 30)).gate).toBe(false); // 60%, floor too low
    expect(paperLine(mk(200, 120)).gate).toBe(false); // 60%, floor ~53%: passes 52.6% but not 56.8%
    expect(paperLine(mk(200, 140)).gate).toBe(true); // 70%, floor ~63%
    expect(paperLine(mk(10, 5)).pnl).toBeCloseTo(5 * 0.76 - 5);
  });
  it("record says paper only and never shows a wallet", () => {
    const t = formatPaper("BTC", [settlePaper(paperBets({ asset: "BTC", side: "UP", trigger: "settled", at: T, entry: 100 })[0]!, 101)]);
    expect(t).toContain("paper only");
    expect(t).toContain("1 of 1 won");
    expect(t).not.toContain("0x");
  });
  it("weekOf is Monday 00:00 UTC", () => {
    expect(new Date(weekOf(T)).toISOString()).toBe("2026-12-14T00:00:00.000Z");
  });
});
