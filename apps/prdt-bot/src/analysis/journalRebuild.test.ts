import { describe, it, expect } from "vitest";
import { dedupeLogged, mergeJournal, parseLoggedAlerts, rebuildCalls, roundingMargin, toJsonl } from "./journalRebuild.js";
import { DEFAULT_FADE_PARAMS } from "./fade.js";
import { NEAR_LOW_FILTER } from "../watch/fadeWatch.js";
import type { Candle } from "../feed/binance.js";

const BAR = 300_000;
const series = (start: number, closes: number[]): Candle[] =>
  closes.map((close, i) => ({ openTime: start + i * BAR, open: close, high: close, low: close, close, volume: 1, closeTime: start + (i + 1) * BAR - 1 }));

const LOG = [
  "2026-11-10T08:18:28.1766817Z 🔔 PeeperBot SIGNAL (dry-run)",
  "2026-11-10T08:18:28.1768217Z BTCUSDT · 30m · UP @ 0",
  "2026-11-10T08:18:28.1770011Z TEST — this is what a fade alert looks like.",
  "2026-11-10T15:55:03.3410229Z 🔔 PeeperBot SIGNAL (dry-run)",
  "2026-11-10T15:55:03.3410685Z BTCUSDT · 30m · UP @ 73173.4",
  "2026-11-10T15:55:03.3411004Z confidence 56% · fade-watch",
  "2026-11-25T14:00:03.4000000Z [fadewatch] BTCUSDT: 5% up the 24h range → near the low",
  "2026-11-25T14:00:03.6501814Z 🔔 BTC — bet UP, 30 min @ 58,072",
  "2026-11-25T14:00:03.6502968Z Enter now · settles ~14:30 UTC (sent 3s after the close).",
  "2026-11-25T14:00:04.0789402Z [fadewatch] BTCUSDT: MSTRUSDT -2.29% over the window (Peeper 1.02, recorded only)",
  "2026-11-25T14:00:04.1000000Z [fadewatch] ETHUSDT: MSTRUSDT no data over the window (Peeper 1.02, recorded only)",
  "2026-11-25T14:00:04.6501814Z 🔔 BTC — bet UP, 30 min @ 58,072",
].join("\n");

describe("parseLoggedAlerts", () => {
  it("reads both formats, drops tests, picks up the confirm and band lines of its own symbol", () => {
    const a = dedupeLogged(parseLoggedAlerts(LOG));
    expect(a).toHaveLength(2);
    expect(a[0]).toMatchObject({ symbol: "BTCUSDT", shownPrice: 73173.4, exactPrice: true, bandChecked: false });
    expect(a[0]!.confirm).toBeUndefined();
    expect(a[1]).toMatchObject({ symbol: "BTCUSDT", shownPrice: 58072, exactPrice: false, bandChecked: true, confirm: { symbol: "MSTRUSDT", pct: -0.0229 } });
  });
});

describe("rebuildCalls", () => {
  const start = Date.parse("2026-11-25T13:00:00Z");
  // 12 bars to 14:00; the last 6 drop BTC 1.3% and CORE 1.7%.
  const btc = series(start, [58840, 58840, 58840, 58840, 58840, 58840, 58840, 58700, 58500, 58300, 58200, 58100, 58072.3]);
  const core = series(start, [1, 1, 1, 1, 1, 1, 1, 0.995, 0.99, 0.988, 0.986, 0.984, 0.983]);
  const alert = { symbol: "BTCUSDT", bet: "UP" as const, holdMin: 30, sentAt: Date.parse("2026-11-25T14:05:03.65Z"), shownPrice: 58072, exactPrice: false, bandChecked: false };

  it("recomputes the call from the feed, keyed on the exact bar close", () => {
    const { calls, issues } = rebuildCalls([alert], core, { BTCUSDT: btc }, { leadSymbol: "COREUSDT", params: DEFAULT_FADE_PARAMS, band: NEAR_LOW_FILTER.band });
    expect(issues).toEqual([]);
    const c = calls[0]!;
    expect(c.barClose).toBe(Date.parse("2026-11-25T14:05:00Z") - 1);
    expect(c.signalClose).toBe(58072.3);
    expect(c.alertPrice).toBe(58072); // the logged live price, not the bar close
    expect(roundingMargin(c)).toBe(0.5);
    expect(c.lateSec).toBe(4);
    expect(c.settleAt).toBe(alert.sentAt + 30 * 60_000);
    expect(c.ownPct).toBeCloseTo(58072.3 / 58840 - 1, 9);
    expect(c.leadPct).toBeCloseTo(0.983 - 1, 9);
    expect(toJsonl(calls).trim().split("\n")).toHaveLength(1);
  });

  it("still writes a sent call the feed does not reproduce, and flags it", () => {
    const { calls, issues } = rebuildCalls([alert], core, { BTCUSDT: btc }, { leadSymbol: "COREUSDT", params: { ...DEFAULT_FADE_PARAMS, leadMovePct: 0.05 }, band: NEAR_LOW_FILTER.band });
    expect(calls).toHaveLength(1);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.issue).toMatch(/does not reproduce/);
  });
});

describe("mergeJournal", () => {
  const live =
    JSON.stringify({ ts: 2000, symbol: "BTCUSDT", barClose: 1999, alertPrice: 100.37, telegramMessageId: 7 }) + "\n" +
    JSON.stringify({ ts: 5000, symbol: "ETHUSDT", barClose: 4999, alertPrice: 10 }) + "\n";
  const rebuilt =
    JSON.stringify({ ts: 1000, symbol: "BTCUSDT", barClose: 999, alertPrice: 99 }) + "\n" +
    JSON.stringify({ ts: 2001, symbol: "BTCUSDT", barClose: 1999, alertPrice: 100 }) + "\n" + // same call as live: skipped
    JSON.stringify({ ts: 3000, symbol: "ETHUSDT", barClose: 2999, alertPrice: 11 }) + "\n";

  it("keeps live rows byte for byte, adds only missing calls, in time order", () => {
    const m = mergeJournal(live, rebuilt);
    expect(m).toMatchObject({ kept: 2, added: 2, alreadyThere: 1 });
    const lines = m.text.trim().split("\n");
    expect(lines.map((l) => JSON.parse(l).ts)).toEqual([1000, 2000, 3000, 5000]);
    expect(lines[1]).toBe(live.split("\n")[0]); // the live row, Telegram id and all
  });

  it("is idempotent", () => {
    const once = mergeJournal(live, rebuilt).text;
    const twice = mergeJournal(once, rebuilt);
    expect(twice.added).toBe(0);
    expect(twice.text).toBe(once);
  });

  it("works on an empty live journal", () => {
    expect(mergeJournal("", rebuilt).added).toBe(3);
  });
});
