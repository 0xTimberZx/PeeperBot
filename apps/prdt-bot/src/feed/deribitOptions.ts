// Hourly snapshots of Deribit BTC option positioning, for a later "pin" test:
// does BTC drift toward the biggest open-interest strikes (or max pain) into
// Deribit's daily 08:00 UTC expiry? Deribit doesn't give old open interest away
// free, so the only honest way to test it is to record it from now on.
//
// Logging only: nothing here alerts, trades or changes a call. One line per
// snapshot in data/deribit-oi.jsonl (kept by the fade watch's cache/artifact).

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const API = "https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=BTC&kind=option";

export interface StrikeOi {
  strike: number;
  /** Open interest in BTC. */
  callOi: number;
  putOi: number;
}

export interface ExpirySnapshot {
  /** Expiry time (ms): Deribit options expire at 08:00 UTC. */
  expiry: number;
  label: string; // e.g. 24DEC26
  strikes: StrikeOi[];
  totalCallOi: number;
  totalPutOi: number;
  /** Settlement price that pays option holders least. */
  maxPain: number | null;
  /** Strikes with the most combined open interest, biggest first. */
  topStrikes: number[];
}

export interface OiSnapshot {
  ts: number;
  /** Deribit's underlying price for the nearest expiry. */
  underlying: number | null;
  expiries: ExpirySnapshot[];
}

interface BookSummary {
  instrument_name: string;
  open_interest?: number;
  underlying_price?: number;
}

const MONTHS: Record<string, number> = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };

/** "BTC-24DEC26-95000-C" → its parts, or null. */
export function parseInstrument(name: string): { label: string; expiry: number; strike: number; type: "C" | "P" } | null {
  const m = /^BTC-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/.exec(name);
  if (m === null) return null;
  const [, d, mon, yy, k, t] = m;
  const month = MONTHS[mon!];
  if (month === undefined) return null;
  return { label: `${d}${mon}${yy}`, expiry: Date.UTC(2000 + Number(yy), month, Number(d), 8), strike: Number(k), type: t as "C" | "P" };
}

/** The settlement price (among the listed strikes) that pays option holders least. */
export function maxPain(strikes: readonly StrikeOi[]): number | null {
  if (strikes.length === 0) return null;
  let best: number | null = null;
  let bestPay = Infinity;
  for (const { strike: s } of strikes) {
    let pay = 0;
    for (const k of strikes) pay += k.callOi * Math.max(0, s - k.strike) + k.putOi * Math.max(0, k.strike - s);
    if (pay < bestPay) {
      bestPay = pay;
      best = s;
    }
  }
  return best;
}

/** Build a snapshot of the `keep` nearest unexpired expiries from Deribit's book summary. */
export function buildSnapshot(rows: readonly BookSummary[], now: number, keep = 2): OiSnapshot {
  const byExpiry = new Map<number, { label: string; strikes: Map<number, StrikeOi>; underlying: number | null }>();
  for (const r of rows) {
    const p = parseInstrument(r.instrument_name);
    if (p === null || p.expiry <= now) continue;
    let e = byExpiry.get(p.expiry);
    if (e === undefined) {
      e = { label: p.label, strikes: new Map(), underlying: null };
      byExpiry.set(p.expiry, e);
    }
    if (e.underlying === null && typeof r.underlying_price === "number") e.underlying = r.underlying_price;
    const s = e.strikes.get(p.strike) ?? { strike: p.strike, callOi: 0, putOi: 0 };
    const oi = typeof r.open_interest === "number" ? r.open_interest : 0;
    if (p.type === "C") s.callOi += oi;
    else s.putOi += oi;
    e.strikes.set(p.strike, s);
  }
  const nearest = [...byExpiry.entries()].sort((a, b) => a[0] - b[0]).slice(0, keep);
  const expiries: ExpirySnapshot[] = nearest.map(([expiry, e]) => {
    // Strikes within ±20% of the price: far ones barely matter for a pin and would bloat the log.
    const near = (k: number): boolean => e.underlying === null || Math.abs(k / e.underlying - 1) <= 0.2;
    const strikes = [...e.strikes.values()].filter((s) => (s.callOi > 0 || s.putOi > 0) && near(s.strike)).sort((a, b) => a.strike - b.strike);
    return {
      expiry,
      label: e.label,
      strikes,
      totalCallOi: strikes.reduce((a, s) => a + s.callOi, 0),
      totalPutOi: strikes.reduce((a, s) => a + s.putOi, 0),
      maxPain: maxPain(strikes),
      topStrikes: [...strikes].sort((a, b) => b.callOi + b.putOi - (a.callOi + a.putOi)).slice(0, 3).map((s) => s.strike),
    };
  });
  return { ts: now, underlying: nearest[0]?.[1].underlying ?? null, expiries };
}

export async function fetchSnapshot(now: number, fetchImpl: typeof fetch = fetch): Promise<OiSnapshot> {
  const res = await fetchImpl(API, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`deribit ${res.status} ${res.statusText}`);
  const body = (await res.json()) as { result?: BookSummary[] };
  if (!Array.isArray(body.result)) throw new Error("deribit: no result in response");
  return buildSnapshot(body.result, now);
}

/** Takes a snapshot about once an hour; never throws. */
export class DeribitOiLogger {
  private next = 0;
  /** The most recent snapshot taken by this process. */
  latest: OiSnapshot | null = null;
  constructor(
    private readonly path: string,
    private readonly everyMs = 3_600_000,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  async maybeSnapshot(now: number): Promise<boolean> {
    if (now < this.next) return false;
    this.next = now + this.everyMs;
    try {
      const snap = await fetchSnapshot(now, this.fetchImpl);
      mkdirSync(dirname(this.path), { recursive: true });
      appendFileSync(this.path, JSON.stringify(snap) + "\n");
      this.latest = snap;
      const e = snap.expiries[0];
      console.log(
        `[deribit] snapshot · ${e === undefined ? "no expiries" : `${e.label}: ${e.strikes.length} strikes, max pain ${e.maxPain}, top ${e.topStrikes.join("/")}`}` +
          ` · underlying ${snap.underlying ?? "?"}`
      );
      return true;
    } catch (err) {
      console.error("[deribit] snapshot failed:", (err as Error).message);
      this.next = now + 10 * 60_000; // retry in 10 minutes
      return false;
    }
  }
}

/** For the report: how many snapshots, since when. */
export function snapshotSummary(path: string): { n: number; first: number | null; last: number | null } {
  let raw = "";
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return { n: 0, first: null, last: null };
  }
  const ts = raw
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => {
      try {
        return (JSON.parse(l) as OiSnapshot).ts;
      } catch {
        return NaN;
      }
    })
    .filter((t) => Number.isFinite(t));
  return { n: ts.length, first: ts.length ? Math.min(...ts) : null, last: ts.length ? Math.max(...ts) : null };
}

const usd = (x: number): string => x.toLocaleString("en-US", { maximumFractionDigits: 0 });

/** The daily note: today's expiry positioning, plainly labelled as untested. */
export function formatDailyNote(snap: OiSnapshot): string | null {
  const e = snap.expiries[0];
  if (e === undefined || snap.underlying === null) return null;
  const px = snap.underlying;
  const vs = (k: number): string => {
    const d = (k / px - 1) * 100;
    return Math.abs(d) < 0.05 ? "at the price" : `${Math.abs(d).toFixed(1)}% ${d > 0 ? "above" : "below"}`;
  };
  const hoursLeft = Math.max(0, Math.round((e.expiry - snap.ts) / 3_600_000));
  const pcr = e.totalCallOi > 0 ? e.totalPutOi / e.totalCallOi : null;
  return [
    `📊 Deribit options · ${e.label} 08:00 UTC expiry (in ~${hoursLeft}h) · info, not a signal`,
    `BTC ${usd(px)}${e.maxPain === null ? "" : ` · max pain ${usd(e.maxPain)} (${vs(e.maxPain)})`}`,
    `Biggest strikes: ${e.topStrikes.map((k) => `${usd(k)} (${vs(k)})`).join(" · ")}`,
    `Open: ${usd(e.totalCallOi)} BTC calls · ${usd(e.totalPutOi)} BTC puts${pcr === null ? "" : ` (put/call ${pcr.toFixed(2)})`}`,
    "Untested: whether BTC drifts toward these into expiry is what the pin test (from late Jan) will check.",
  ].join("\n");
}

/** Sends the daily note once a day after `hourUtc`, from a fresh snapshot. Never throws. */
export class DeribitDailyNote {
  constructor(
    private readonly statePath: string,
    private readonly send: (text: string) => Promise<void>,
    private readonly hourUtc = 6
  ) {}

  private sentDay(): string | null {
    try {
      return (JSON.parse(readFileSync(this.statePath, "utf8")) as { day?: string }).day ?? null;
    } catch {
      return null;
    }
  }

  async maybeSend(now: number, latest: OiSnapshot | null): Promise<boolean> {
    const day = new Date(now).toISOString().slice(0, 10);
    if (new Date(now).getUTCHours() < this.hourUtc || new Date(now).getUTCHours() >= 8) return false; // only before today's expiry
    if (this.sentDay() === day) return false;
    if (latest === null || now - latest.ts > 2 * 3_600_000) return false; // wait for a fresh snapshot
    const text = formatDailyNote(latest);
    if (text === null) return false;
    try {
      await this.send(text);
      mkdirSync(dirname(this.statePath), { recursive: true });
      writeFileSync(this.statePath, JSON.stringify({ day }));
      return true;
    } catch (err) {
      console.error("[deribit] daily note failed:", (err as Error).message);
      return false;
    }
  }
}
