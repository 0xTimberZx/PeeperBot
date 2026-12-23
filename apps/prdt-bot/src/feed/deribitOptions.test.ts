import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildSnapshot, maxPain, parseInstrument, DeribitOiLogger, snapshotSummary } from "./deribitOptions.js";

const NOW = Date.UTC(2026, 11, 23, 12); // 23 Dec 2026 12:00 UTC

describe("parseInstrument", () => {
  it("reads Deribit option names, expiring 08:00 UTC", () => {
    expect(parseInstrument("BTC-24DEC26-95000-C")).toEqual({ label: "24DEC26", expiry: Date.UTC(2026, 11, 24, 8), strike: 95000, type: "C" });
    expect(parseInstrument("BTC-3JAN27-48000-P")).toMatchObject({ expiry: Date.UTC(2027, 0, 3, 8), type: "P" });
    expect(parseInstrument("BTC-PERPETUAL")).toBeNull();
    expect(parseInstrument("ETH-24DEC26-3000-C")).toBeNull();
  });
});

describe("maxPain", () => {
  it("is the strike that pays holders least", () => {
    // Big call OI at 50k and big put OI at 46k: least paid out in between.
    const strikes = [
      { strike: 46000, callOi: 0, putOi: 100 },
      { strike: 48000, callOi: 5, putOi: 5 },
      { strike: 50000, callOi: 100, putOi: 0 },
    ];
    expect(maxPain(strikes)).toBe(48000);
    expect(maxPain([])).toBeNull();
  });
});

describe("buildSnapshot", () => {
  it("keeps the two nearest unexpired expiries, near-the-money strikes, and their top strikes", () => {
    const rows = [
      { instrument_name: "BTC-23DEC26-48000-C", open_interest: 50, underlying_price: 48000 }, // expired at 08:00 today
      { instrument_name: "BTC-24DEC26-48000-C", open_interest: 10, underlying_price: 48100 },
      { instrument_name: "BTC-24DEC26-48000-P", open_interest: 30, underlying_price: 48100 },
      { instrument_name: "BTC-24DEC26-50000-C", open_interest: 25, underlying_price: 48100 },
      { instrument_name: "BTC-24DEC26-90000-C", open_interest: 999, underlying_price: 48100 }, // far OTM: dropped
      { instrument_name: "BTC-25DEC26-49000-C", open_interest: 5, underlying_price: 48150 },
      { instrument_name: "BTC-31DEC26-49000-C", open_interest: 5, underlying_price: 48200 }, // third expiry: dropped
      { instrument_name: "BTC-PERPETUAL", open_interest: 1e6 },
    ];
    const s = buildSnapshot(rows, NOW);
    expect(s.underlying).toBe(48100);
    expect(s.expiries.map((e) => e.label)).toEqual(["24DEC26", "25DEC26"]);
    const d = s.expiries[0]!;
    expect(d.strikes).toEqual([
      { strike: 48000, callOi: 10, putOi: 30 },
      { strike: 50000, callOi: 25, putOi: 0 },
    ]);
    expect(d.totalCallOi).toBe(35);
    expect(d.topStrikes).toEqual([48000, 50000]);
    expect(d.maxPain).toBe(48000);
  });
});

describe("DeribitOiLogger", () => {
  it("appends one snapshot an hour and survives a failed fetch", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "deribit-")), "oi.jsonl");
    let fail = false;
    const fake = (async () =>
      fail
        ? new Response("down", { status: 503, statusText: "Service Unavailable" })
        : new Response(JSON.stringify({ result: [{ instrument_name: "BTC-24DEC26-48000-C", open_interest: 3, underlying_price: 48000 }] }), { status: 200 })) as unknown as typeof fetch;
    const log = new DeribitOiLogger(path, 3_600_000, fake);
    expect(await log.maybeSnapshot(NOW)).toBe(true);
    expect(await log.maybeSnapshot(NOW + 60_000)).toBe(false); // not an hour yet
    fail = true;
    expect(await log.maybeSnapshot(NOW + 3_600_000)).toBe(false); // failed: no line, retries later
    fail = false;
    expect(await log.maybeSnapshot(NOW + 3_600_000 + 10 * 60_000)).toBe(true);
    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).expiries[0].maxPain).toBe(48000);
    expect(snapshotSummary(path)).toMatchObject({ n: 2, first: NOW });
  });
});

describe("daily Deribit note", () => {
  const snap = (ts: number) => ({
    ts,
    underlying: 47340,
    expiries: [{ expiry: Date.UTC(2026, 11, 24, 8), label: "24DEC26", strikes: [], totalCallOi: 1200, totalPutOi: 900, maxPain: 46000, topStrikes: [50000, 46000, 43000] }],
  });

  it("reads plainly and says it's untested", async () => {
    const { formatDailyNote } = await import("./deribitOptions.js");
    const t = formatDailyNote(snap(Date.UTC(2026, 11, 24, 6)))!;
    expect(t).toContain("24DEC26 08:00 UTC expiry (in ~2h) · info, not a signal");
    expect(t).toContain("max pain 46,000 (2.8% below)");
    expect(t).toContain("50,000 (5.6% above) · 46,000 (2.8% below) · 43,000 (9.2% below)");
    expect(t).toContain("put/call 0.75");
    expect(t).toContain("Untested");
    expect(t).not.toMatch(/core/i);
  });

  it("sends once a day between 06:00 and 08:00 UTC, only from a fresh snapshot", async () => {
    const { DeribitDailyNote } = await import("./deribitOptions.js");
    const dir = mkdtempSync(join(tmpdir(), "deribitnote-"));
    const sent: string[] = [];
    const note = new DeribitDailyNote(join(dir, "note.json"), async (t) => void sent.push(t));
    const day = Date.UTC(2026, 11, 24);
    expect(await note.maybeSend(day + 5 * 3_600_000, snap(day + 5 * 3_600_000))).toBe(false); // before 06:00
    expect(await note.maybeSend(day + 6 * 3_600_000, null)).toBe(false); // no snapshot yet
    expect(await note.maybeSend(day + 6 * 3_600_000, snap(day + 3 * 3_600_000))).toBe(false); // stale
    expect(await note.maybeSend(day + 6 * 3_600_000, snap(day + 6 * 3_600_000 - 60_000))).toBe(true);
    expect(await note.maybeSend(day + 7 * 3_600_000, snap(day + 7 * 3_600_000))).toBe(false); // already sent today
    const again = new DeribitDailyNote(join(dir, "note.json"), async (t) => void sent.push(t));
    expect(await again.maybeSend(day + 7 * 3_600_000, snap(day + 7 * 3_600_000))).toBe(false); // survives a restart
    expect(await note.maybeSend(day + 30 * 3_600_000, snap(day + 30 * 3_600_000))).toBe(true); // next day 06:00
    expect(sent).toHaveLength(2);
  });
});
