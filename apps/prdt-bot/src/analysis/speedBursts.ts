// Losing bursts on a binary-options venue → bet the retrace.
//
// Venue-agnostic: the functions below take ScoredBet entries from any source.
// Speed Markets (feed/speedMarkets.ts) gives one entry per wallet bet, scored by
// scoreBets(); PancakeSwap Prediction (analysis/pancakeBursts.ts) gives one entry
// per round pool side, scored from the contract's settled prices. The Speed
// Markets wording below is the original study's.
//
// Idea under test: when short-expiry Speed Markets bets keep landing on one
// side and keep losing (e.g. many DOWN bets while BTC squeezes up), the move
// tends to retrace once that losing flow stops. So after a burst of losing
// DOWN bets ends, bet DOWN (the side the losers were on) for H minutes.
//
// Definitions (fixed before looking at results):
//   short bet     expiry − creation ≤ 15 min
//   lost          scored from the exchange price feed, not from on-chain P&L:
//                 price at expiry = open of the 1m bar nearest the strike time
//                 (expiries fall on arbitrary seconds); UP lost if price ≤
//                 strike, DOWN lost if price ≥ strike. 1m bars are coarse for
//                 1-minute bets, so the CLI also reruns the grid with the
//                 contract's own win/lose flag as a sensitivity check
//   run           same-side short bets with no gap ≥ quiet (15 min) between
//                 consecutive creations; mode "all" pools every wallet, mode
//                 "wallet" builds runs per wallet
//   signal        at T = last bet of the run + quiet, if the group (all wallets,
//                 or that wallet) has ≥ N lost same-side short bets settling in
//                 [T − W, T]. Every bet of the run is settled by T.
//   trade         side = the losers' side; entry = the 5m close at or after T;
//                 settle H later; strictly in the bet's direction wins (flat loses)
//   control       for each signal, the K bar closes nearest in time with the
//                 same-sign W-minute price move within 0.8×–1.25× of the
//                 signal's, no signal of the same cell in [C − W, C + 2h], and
//                 no burst (N losers within W, either side) under way at C;
//                 same bet, same hold. Tests whether the burst adds anything
//                 beyond plain mean reversion after a move of that size.
//
// Wallets are anonymous integer keys here; nothing in this module reports one.

import type { Candle } from "../feed/binance.js";
import { wilsonLower } from "./leadLag.js";

const MIN = 60_000;
const BAR = 5 * MIN;

export type BetSide = "UP" | "DOWN";

export interface BurstBet {
  createdAt: number;
  strikeTime: number;
  strikePrice: number;
  direction: BetSide;
  /** Anonymous wallet key. */
  wallet: number;
}

export interface ScoredBet extends BurstBet {
  /** Lost, per the exchange feed (scoreBets) or the venue's own settled result. null if unknown. */
  lost: boolean | null;
}

export const SHORT_MAX_MS = 15 * MIN;

export const isShort = (b: BurstBet): boolean => b.strikeTime - b.createdAt <= SHORT_MAX_MS && b.strikeTime > b.createdAt;

/** Price at time t from 1m bars: the open of the minute nearest t. */
export function priceAt1m(byOpen: Map<number, Candle>, t: number): number | null {
  const c = byOpen.get(Math.round(t / MIN) * MIN);
  return c ? c.open : null;
}

export function scoreBets(bets: readonly BurstBet[], candles1m: readonly Candle[]): ScoredBet[] {
  const byOpen = new Map(candles1m.map((c) => [c.openTime, c]));
  return bets.map((b) => {
    const px = priceAt1m(byOpen, b.strikeTime);
    const lost = px === null ? null : b.direction === "UP" ? px <= b.strikePrice : px >= b.strikePrice;
    return { ...b, lost };
  });
}

export type BurstMode = "all" | "wallet";

export interface BurstParams {
  windowMs: number;
  minLosers: number;
  quietMs: number;
  mode: BurstMode;
}

export interface BurstSignal {
  /** Moment the burst ended (ms). */
  time: number;
  /** Side the losers were on = side we bet. */
  side: BetSide;
  losers: number;
}

export function burstSignals(bets: readonly ScoredBet[], p: BurstParams): BurstSignal[] {
  const out: BurstSignal[] = [];
  for (const side of ["UP", "DOWN"] as BetSide[]) {
    const mine = bets.filter((b) => b.direction === side && isShort(b)).sort((a, b) => a.createdAt - b.createdAt);
    const groups = new Map<number, ScoredBet[]>();
    if (p.mode === "all") groups.set(-1, mine);
    else for (const b of mine) (groups.get(b.wallet) ?? groups.set(b.wallet, []).get(b.wallet)!).push(b);
    for (const g of groups.values()) {
      // Losses sorted by settle time, for window counts.
      const losses = g.filter((b) => b.lost === true).map((b) => b.strikeTime).sort((a, b) => a - b);
      if (losses.length < p.minLosers) continue;
      for (let i = 0; i < g.length; i++) {
        const next = g[i + 1];
        if (next !== undefined && next.createdAt - g[i]!.createdAt < p.quietMs) continue;
        const T = g[i]!.createdAt + p.quietMs;
        const n = countIn(losses, T - p.windowMs, T);
        if (n >= p.minLosers) out.push({ time: T, side, losers: n });
      }
    }
  }
  // One signal per side per entry bar.
  const seen = new Set<string>();
  return out
    .sort((a, b) => a.time - b.time)
    .filter((s) => {
      const k = `${s.side}:${Math.ceil(s.time / BAR)}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

/** Spans during which a burst is under way: ≥ N same-side short losers of one group settled in the last W. Merged, ascending. */
export function activeBursts(bets: readonly ScoredBet[], p: BurstParams): [number, number][] {
  const groups = new Map<string, number[]>();
  for (const b of bets) {
    if (b.lost !== true || !isShort(b)) continue;
    const k = `${b.direction}:${p.mode === "all" ? "" : b.wallet}`;
    const g = groups.get(k);
    if (g) g.push(b.strikeTime);
    else groups.set(k, [b.strikeTime]);
  }
  const spans: [number, number][] = [];
  for (const g of groups.values()) {
    g.sort((a, b) => a - b);
    for (let i = 0; i + p.minLosers <= g.length; i++) {
      const reached = g[i + p.minLosers - 1]!;
      if (reached - g[i]! <= p.windowMs) spans.push([reached, g[i]! + p.windowMs]);
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last !== undefined && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
    else out.push([s[0], s[1]]);
  }
  return out;
}

/** Count of sorted values in [a, b]. */
function countIn(sorted: readonly number[], a: number, b: number): number {
  const lo = lowerBound(sorted, a);
  const hi = lowerBound(sorted, b + 1);
  return hi - lo;
}

function lowerBound(xs: readonly number[], v: number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (xs[m]! < v) lo = m + 1;
    else hi = m;
  }
  return lo;
}

export interface Bars5 {
  /** Close price by bar close time (= openTime + 5m). */
  closeAt: Map<number, number>;
  times: number[];
}

export function bars5(candles5m: readonly Candle[]): Bars5 {
  const closeAt = new Map<number, number>();
  for (const c of candles5m) closeAt.set(c.openTime + BAR, c.close);
  return { closeAt, times: [...closeAt.keys()].sort((a, b) => a - b) };
}

/** Win/loss of betting `side` from the close at E for H minutes; null without data. */
export function betResult(b: Bars5, side: BetSide, E: number, holdMin: number): boolean | null {
  const e = b.closeAt.get(E);
  const s = b.closeAt.get(E + holdMin * MIN);
  if (e === undefined || s === undefined) return null;
  return side === "UP" ? s > e : s < e;
}

/** Price move over the W before E (fraction); null without data. */
export function moveBefore(b: Bars5, E: number, windowMs: number): number | null {
  const e = b.closeAt.get(E);
  const s = b.closeAt.get(E - windowMs);
  if (e === undefined || s === undefined) return null;
  return e / s - 1;
}

export interface BurstTrade {
  signal: BurstSignal;
  entry: number;
  move: number | null;
  /** By hold (minutes). */
  won: Record<number, boolean | null>;
  /** Control results by hold: pooled over the matched bars. */
  control: Record<number, boolean[]>;
}

export const HOLDS = [30, 60, 120];
export const CONTROL_K = 10;

export function burstTrades(signals: readonly BurstSignal[], b: Bars5, windowMs: number, holds = HOLDS, k = CONTROL_K, active: readonly [number, number][] = []): BurstTrade[] {
  const maxHold = Math.max(...holds) * MIN;
  // Bars blocked for control: near any signal of this cell (either side).
  const sigEntries = signals.map((s) => Math.ceil(s.time / BAR) * BAR).sort((x, y) => x - y);
  const activeStarts = active.map((a) => a[0]);
  const blocked = (C: number): boolean => {
    const a = active[lowerBound(activeStarts, C + 1) - 1];
    if (a !== undefined && C <= a[1]) return true;
    const i = lowerBound(sigEntries, C - windowMs);
    return i < sigEntries.length && sigEntries[i]! <= C + maxHold;
  };
  return signals.map((signal) => {
    const entry = Math.ceil(signal.time / BAR) * BAR;
    const move = moveBefore(b, entry, windowMs);
    const won: Record<number, boolean | null> = {};
    const control: Record<number, boolean[]> = {};
    for (const h of holds) {
      won[h] = betResult(b, signal.side, entry, h);
      control[h] = [];
    }
    if (move !== null && move !== 0) {
      // Walk outward from the entry, alternating sides, until k matches.
      const lo = Math.min(move * 0.8, move * 1.25);
      const hi = Math.max(move * 0.8, move * 1.25);
      let found = 0;
      const limit = 60 * 86_400_000;
      for (let d = BAR; found < k && d <= limit; d += BAR) {
        for (const C of [entry - d, entry + d]) {
          if (found >= k || blocked(C)) continue;
          const m = moveBefore(b, C, windowMs);
          if (m === null || m < lo || m > hi) continue;
          const rs = holds.map((h) => betResult(b, signal.side, C, h));
          if (rs.some((r) => r === null)) continue;
          holds.forEach((h, j) => control[h]!.push(rs[j]!));
          found++;
        }
      }
    }
    return { signal, entry, move, won, control };
  });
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

/** Split trades into `parts` equal calendar slices of [start, end). */
export function slices<T extends { entry: number }>(trades: readonly T[], start: number, end: number, parts: number): T[][] {
  const out: T[][] = Array.from({ length: parts }, () => []);
  const span = (end - start) / parts;
  for (const t of trades) {
    if (t.entry < start || t.entry >= end) continue;
    out[Math.min(parts - 1, Math.floor((t.entry - start) / span))]!.push(t);
  }
  return out;
}

export interface CellResult {
  mode: BurstMode;
  windowMin: number;
  minLosers: number;
  signals: number;
  bySide: Record<BetSide, number>;
  rows: {
    side: BetSide;
    hold: number;
    all: Bucket;
    halves: Bucket[];
    thirds: Bucket[];
    control: Bucket;
    /** floor > breakeven in both halves and every third. */
    passes: boolean;
  }[];
}

export function evaluateCell(trades: readonly BurstTrade[], p: BurstParams, start: number, end: number, be: number, holds = HOLDS): CellResult {
  const rows: CellResult["rows"] = [];
  const bySide: Record<BetSide, number> = { UP: 0, DOWN: 0 };
  for (const t of trades) bySide[t.signal.side]++;
  for (const side of ["UP", "DOWN"] as BetSide[]) {
    const ts = trades.filter((t) => t.signal.side === side);
    for (const h of holds) {
      const f = (x: readonly BurstTrade[]): Bucket => bucket(x.map((t) => t.won[h]!));
      const halves = slices(ts, start, end, 2).map(f);
      const thirds = slices(ts, start, end, 3).map(f);
      rows.push({
        side,
        hold: h,
        all: f(ts),
        halves,
        thirds,
        control: bucket(ts.flatMap((t) => t.control[h]!)),
        passes: [...halves, ...thirds].every((x) => x.n > 0 && x.floor > be),
      });
    }
  }
  return { mode: p.mode, windowMin: p.windowMs / MIN, minLosers: p.minLosers, signals: trades.length, bySide, rows };
}

/** The fixed grid: modes × W 60/120m × N 5/10/20, quiet 15m, holds 30/60/120m. */
export const GRID_WINDOWS_MIN = [60, 120];
export const GRID_MIN_LOSERS = [5, 10, 20];
export const QUIET_MS = 15 * MIN;

export function runBurstGrid(scored: readonly ScoredBet[], b5: Bars5, start: number, end: number, be: number, modes: readonly BurstMode[] = ["all", "wallet"]): CellResult[] {
  const cells: CellResult[] = [];
  for (const mode of modes) {
    for (const w of GRID_WINDOWS_MIN) {
      for (const n of GRID_MIN_LOSERS) {
        const p: BurstParams = { mode, windowMs: w * MIN, minLosers: n, quietMs: QUIET_MS };
        const trades = burstTrades(burstSignals(scored, p), b5, p.windowMs, HOLDS, CONTROL_K, activeBursts(scored, p));
        cells.push(evaluateCell(trades, p, start, end, be));
      }
    }
  }
  return cells;
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
const cellStr = (x: Bucket): string => (x.n === 0 ? "—" : `${pct(x.rate)} (${pct(x.floor)}) n=${x.n}`);

export function formatBursts(cells: readonly CellResult[], meta: { title: string; be: number; lines: string[] }): string {
  const L = [`═══════ ${meta.title} ═══════`, ...meta.lines, `breakeven ${pct(meta.be)} · cells show win rate (Wilson 95% floor) n`, ""];
  L.push("Signals per cell (bet side = losers' side):");
  for (const c of cells) L.push(`  ${c.mode.padEnd(6)} W=${String(c.windowMin).padStart(3)}m N=${String(c.minLosers).padStart(2)}  ${String(c.signals).padStart(5)} signals  (UP ${c.bySide.UP} · DOWN ${c.bySide.DOWN})`);
  for (const c of cells) {
    L.push("", `── mode ${c.mode} · W ${c.windowMin}m · N ${c.minLosers} · ${c.signals} signals ──`);
    for (const r of c.rows) {
      L.push(
        `  bet ${r.side.padEnd(4)} H=${String(r.hold).padStart(3)}m  all ${cellStr(r.all).padEnd(26)} control ${cellStr(r.control).padEnd(26)}${r.passes ? " PASS" : ""}`,
        `      halves ${r.halves.map(cellStr).join(" | ")}`,
        `      thirds ${r.thirds.map(cellStr).join(" | ")}`
      );
    }
  }
  const pass = cells.flatMap((c) => c.rows.filter((r) => r.passes).map((r) => `${c.mode} W${c.windowMin} N${c.minLosers} ${r.side} H${r.hold}`));
  L.push("", `Cells clearing breakeven at the 95% floor in both halves AND every third: ${pass.length === 0 ? "none" : pass.join(", ")}`, "═══════════════════════════════════");
  return L.join("\n");
}
