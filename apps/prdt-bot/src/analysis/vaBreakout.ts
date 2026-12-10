// 4-hour value-area breakout, settled at a session boundary.
//
// Each 4h range (00:00, 04:00, … UTC) builds a volume profile from its 5m bars:
// the POC (the price bin with the most volume) and the value area (the bins
// around the POC that hold 70% of the volume, VAL → VAH). During the NEXT 4h
// range, the first 5m close above VAH is a breakout and the first close below
// VAL is a breakdown. From that close a binary trade runs to the next session
// boundary and settles on the close there:
//
//   Asia / daily   00:00 UTC
//   London open    08:00 Europe/London
//   NY open        09:30 America/New_York
//   NY close       16:00 America/New_York
//
// Both directions are scored: FOLLOW (breakout → UP, breakdown → DOWN) and
// FADE (back toward the POC). Fixed 30m/60m holds are scored as a control.
// No lookahead: the profile uses only the finished range; entry is the close
// of the bar that broke out. Flat counts as a loss.

import type { Candle } from "../feed/binance.js";
import { wilsonLower } from "./leadLag.js";

const BAR = 5 * 60_000;
const RANGE = 4 * 3_600_000;

export interface VaParams {
  /** Price bins in each 4h profile. */
  bins: number;
  /** Share of volume in the value area. */
  valueArea: number;
  /** Skip a boundary closer than this to the entry (ms): too short to be a session trade. */
  minToBoundaryMs: number;
  /** Skip if the next boundary is further than this (ms). */
  maxToBoundaryMs: number;
}

export const DEFAULT_VA_PARAMS: VaParams = { bins: 24, valueArea: 0.7, minToBoundaryMs: 15 * 60_000, maxToBoundaryMs: 12 * 3_600_000 };

export interface Profile {
  poc: number;
  vah: number;
  val: number;
}

/** Volume profile of a set of bars: each bar's volume spread evenly over its high–low. */
export function volumeProfile(bars: readonly Candle[], bins: number, valueArea: number): Profile | null {
  if (bars.length === 0) return null;
  const lo = Math.min(...bars.map((b) => b.low));
  const hi = Math.max(...bars.map((b) => b.high));
  if (!(hi > lo)) return null;
  const step = (hi - lo) / bins;
  const vol = new Array<number>(bins).fill(0);
  for (const b of bars) {
    const a = Math.min(bins - 1, Math.floor((b.low - lo) / step));
    const z = Math.min(bins - 1, Math.floor((b.high - lo) / step));
    const share = b.volume / (z - a + 1);
    for (let k = a; k <= z; k++) vol[k]! += share;
  }
  const total = vol.reduce((s, v) => s + v, 0);
  if (!(total > 0)) return null;
  let poc = 0;
  for (let k = 1; k < bins; k++) if (vol[k]! > vol[poc]!) poc = k;
  let a = poc;
  let z = poc;
  let inside = vol[poc]!;
  while (inside / total < valueArea && (a > 0 || z < bins - 1)) {
    const below = a > 0 ? vol[a - 1]! : -1;
    const above = z < bins - 1 ? vol[z + 1]! : -1;
    if (above >= below) inside += vol[++z]!;
    else inside += vol[--a]!;
  }
  return { poc: lo + (poc + 0.5) * step, val: lo + a * step, vah: lo + (z + 1) * step };
}

export type Session = "asia" | "london" | "nyopen" | "nyclose";
export const SESSIONS: Session[] = ["asia", "london", "nyopen", "nyclose"];

const fmt = (tz: string) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" });
const LON = fmt("Europe/London");
const NY = fmt("America/New_York");
const hm = (f: Intl.DateTimeFormat, t: number): { wd: string; m: number } => {
  const p = f.formatToParts(new Date(t));
  const g = (k: string): string => p.find((x) => x.type === k)?.value ?? "";
  return { wd: g("weekday"), m: Number(g("hour")) * 60 + Number(g("minute")) };
};

/** Which session boundary falls exactly at time t (a 5m bar edge), if any. */
export function boundaryAt(t: number): Session | null {
  if (t % 86_400_000 === 0) return "asia";
  const lon = hm(LON, t);
  if (lon.m === 8 * 60 && lon.wd !== "Sat" && lon.wd !== "Sun") return "london";
  const ny = hm(NY, t);
  if (ny.wd === "Sat" || ny.wd === "Sun") return null;
  if (ny.m === 9 * 60 + 30) return "nyopen";
  if (ny.m === 16 * 60) return "nyclose";
  return null;
}

export type Side = "breakout" | "breakdown";

export interface VaTrade {
  time: number; // entry = close time of the breaking bar
  side: Side;
  /** null when no session boundary was in reach (fixed-hold scores still count). */
  session: Session | null;
  holdMin: number;
  /** Settle price move from entry (signed). */
  move: number;
  /** FOLLOW won to the session boundary: breakout settled higher / breakdown lower. null without a boundary. */
  followWon: boolean | null;
  /** FADE won to the session boundary: the opposite. null without a boundary. */
  fadeWon: boolean | null;
  /** Control: fixed holds. null if out of data. */
  follow30: boolean | null;
  follow60: boolean | null;
  /** Fixed-hold FADE (back toward the POC), scored on its own: flat is a loss. */
  fade15: boolean | null;
  fade30: boolean | null;
  fade60: boolean | null;
}

export function vaTrades(candles: readonly Candle[], p: VaParams = DEFAULT_VA_PARAMS): VaTrade[] {
  // Index bars by open time; only use complete, gap-free 4h ranges.
  const byOpen = new Map(candles.map((c, i) => [c.openTime, i]));
  const out: VaTrade[] = [];
  if (candles.length === 0) return out;
  const first = Math.ceil(candles[0]!.openTime / RANGE) * RANGE;
  const last = candles[candles.length - 1]!.openTime;
  const won = (side: Side, entry: number, settle: number): boolean => (side === "breakout" ? settle > entry : settle < entry);
  for (let r = first; r + 2 * RANGE <= last; r += RANGE) {
    const i0 = byOpen.get(r);
    const iEnd = byOpen.get(r + RANGE - BAR);
    if (i0 === undefined || iEnd === undefined || iEnd - i0 !== RANGE / BAR - 1) continue;
    const prof = volumeProfile(candles.slice(i0, iEnd + 1), p.bins, p.valueArea);
    if (prof === null) continue;
    const taken = new Set<Side>();
    for (let i = iEnd + 1; i < candles.length && candles[i]!.openTime < r + 2 * RANGE; i++) {
      const c = candles[i]!;
      const side: Side | null = c.close > prof.vah ? "breakout" : c.close < prof.val ? "breakdown" : null;
      if (side === null || taken.has(side)) continue;
      taken.add(side);
      const entryT = c.openTime + BAR; // the close
      // Next session boundary at least minToBoundary away.
      let j = i;
      let session: Session | null = null;
      while (++j < candles.length) {
        const t = candles[j]!.openTime + BAR;
        if (t - entryT > p.maxToBoundaryMs) break;
        if (t - entryT < p.minToBoundaryMs) continue;
        session = boundaryAt(t);
        if (session !== null) break;
      }
      const hasSession = session !== null && j < candles.length && candles[j]!.openTime - c.openTime === (j - i) * BAR;
      const settle = hasSession ? candles[j]!.close : c.close;
      const px = (k: number): number | null => (candles[i + k] && candles[i + k]!.openTime - c.openTime === k * BAR ? candles[i + k]!.close : null);
      const at = (k: number): boolean | null => {
        const v = px(k);
        return v === null ? null : won(side, c.close, v);
      };
      const fadeAt = (k: number): boolean | null => {
        const v = px(k);
        return v === null ? null : side === "breakout" ? v < c.close : v > c.close;
      };
      out.push({
        time: entryT,
        side,
        session: hasSession ? session : null,
        holdMin: hasSession ? (j - i) * 5 : 0,
        move: settle / c.close - 1,
        followWon: hasSession ? won(side, c.close, settle) : null,
        fadeWon: hasSession ? (side === "breakout" ? settle < c.close : settle > c.close) : null,
        follow30: at(6),
        follow60: at(12),
        fade15: fadeAt(3),
        fade30: fadeAt(6),
        fade60: fadeAt(12),
      });
    }
  }
  return out;
}

export interface Bucket {
  n: number;
  wins: number;
  rate: number;
  floor: number;
}

export function bucket(results: readonly (boolean | null)[]): Bucket {
  const r = results.filter((x): x is boolean => x !== null);
  const wins = r.filter(Boolean).length;
  return { n: r.length, wins, rate: r.length === 0 ? 0 : wins / r.length, floor: wilsonLower(wins, r.length) };
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
const b = (x: Bucket, be: number): string =>
  x.n === 0 ? "—" : `${pct(x.rate)} (floor ${pct(x.floor)}, n=${x.n})${x.floor > be ? " EDGE" : x.rate > be ? " unproven" : ""}`;

function thirds(trades: readonly VaTrade[]): VaTrade[][] {
  if (trades.length === 0) return [[], [], []];
  const t0 = trades[0]!.time;
  const span = (trades[trades.length - 1]!.time - t0) / 3 || 1;
  const out: VaTrade[][] = [[], [], []];
  for (const t of trades) out[Math.min(2, Math.floor((t.time - t0) / span))]!.push(t);
  return out;
}

export function formatVa(symbol: string, trades: readonly VaTrade[], be: number): string {
  const lines = [`═══════ 4h value-area break → next session boundary · ${symbol} ═══════`, `breakeven ${pct(be)} · ${trades.length} trades`];
  const row = (label: string, ts: readonly VaTrade[]): void => {
    lines.push(
      `  ${label.padEnd(26)} FOLLOW ${b(bucket(ts.map((t) => t.followWon)), be).padEnd(38)} FADE ${b(bucket(ts.map((t) => t.fadeWon)), be)}`
    );
  };
  for (const side of ["breakout", "breakdown"] as Side[]) {
    const all = trades.filter((t) => t.side === side);
    const s = all.filter((t) => t.session !== null);
    lines.push("", `${side.toUpperCase()} (${side === "breakout" ? "close above VAH" : "close below VAL"})`);
    row("all, to next boundary", s);
    for (const ses of SESSIONS) {
      const x = s.filter((t) => t.session === ses);
      if (x.length > 0) row(`  settle at ${ses}`, x);
    }
    const third = (f: (t: VaTrade) => boolean | null): string =>
      thirds(all)
        .map((x) => {
          const k = bucket(x.map(f));
          return k.n === 0 ? "—" : `${pct(k.rate)} (floor ${pct(k.floor)}) n=${k.n}`;
        })
        .join(" / ");
    lines.push(
      `  FIXED-HOLD FADE (every break, ${all.length}):`,
      `    fade 15m                 ${b(bucket(all.map((t) => t.fade15)), be)}`,
      `    fade 30m                 ${b(bucket(all.map((t) => t.fade30)), be)}`,
      `    fade 60m                 ${b(bucket(all.map((t) => t.fade60)), be)}`,
      `    fade 30m by third (old / mid / new): ${third((t) => t.fade30)}`,
      `    fade 15m by third (old / mid / new): ${third((t) => t.fade15)}`,
      `    for reference, follow 30m ${b(bucket(all.map((t) => t.follow30)), be)} · follow 60m ${b(bucket(all.map((t) => t.follow60)), be)}`,
      `  by third (old / mid / new), FOLLOW to boundary: ${thirds(s).map((x) => (x.length === 0 ? "—" : `${pct(bucket(x.map((t) => t.followWon)).rate)} n=${x.length}`)).join(" / ")}`,
      `  median hold ${s.length === 0 ? "—" : `${[...s].sort((a, c) => a.holdMin - c.holdMin)[Math.floor(s.length / 2)]!.holdMin} min`}`
    );
  }
  lines.push("", "A side counts only if FOLLOW or FADE clears breakeven at the 95% floor and holds in every third.", "═══════════════════════════════════");
  return lines.join("\n");
}

export interface VaBreakSignal {
  /** Close time (ms) of the 5m bar that broke out = entry. */
  barClose: number;
  side: Side;
  /** That bar's close = strike. */
  close: number;
  profile: Profile;
}

/**
 * Live version of the trigger in `vaTrades`: is the most recent bar closed
 * before `now` the FIRST close above VAH (breakout) or below VAL (breakdown)
 * in the current 4h range, against the previous complete 4h range's profile?
 * Needs up to 96 5m bars (previous range + current range so far).
 */
export function vaBreakSignal(candles: readonly Candle[], now: number, p: VaParams = DEFAULT_VA_PARAMS): VaBreakSignal | null {
  const bars = candles.filter((c) => c.openTime + BAR <= now).slice().sort((a, b) => a.openTime - b.openTime);
  const last = bars[bars.length - 1];
  if (last === undefined) return null;
  const r = Math.floor(last.openTime / RANGE) * RANGE;
  const prev = bars.filter((c) => c.openTime >= r - RANGE && c.openTime < r);
  if (prev.length !== RANGE / BAR || prev[prev.length - 1]!.openTime - prev[0]!.openTime !== RANGE - BAR) return null;
  const profile = volumeProfile(prev, p.bins, p.valueArea);
  if (profile === null) return null;
  const sideOf = (c: Candle): Side | null => (c.close > profile.vah ? "breakout" : c.close < profile.val ? "breakdown" : null);
  const side = sideOf(last);
  if (side === null) return null;
  // Only the first break of each side in this range.
  if (bars.some((c) => c.openTime >= r && c.openTime < last.openTime && sideOf(c) === side)) return null;
  return { barClose: last.openTime + BAR - 1, side, close: last.close, profile };
}
