// Perp hedge on fade calls — does a leveraged perpetual opened AGAINST each
// fade call "skew the odds"?
//
// Every time the fade rule (analysis/fade.ts: CORE and BTC/ETH dump together
// over 30m → bet the coin UP for 30m on PRDT) calls a bet, the plan also opens
// a perp the OTHER way (a short against an UP call) at the same entry, and
// closes it when the 30m binary expires.
//
// Per trade, in units of the binary stake:
//   binary leg   win → +(payout − 1), lose or flat → −1
//   perp leg     notional = h × stake, margin = notional / L
//                P&L = notional × (entry − exit)/entry for a short (mirror for
//                a long), minus a taker fee on entry and on exit.
//                Funding is ignored: a 30m hold is a small slice of one 8h
//                funding interval, and the sign of funding is not modelled.
//   liquidation  the 1m path over the hold is walked; once the adverse move
//                reaches the liquidation distance the perp is closed and its
//                whole margin (plus the entry fee) is lost at that moment.
//
// Liquidation distance = max(1/L − maintenance, liqFloorShare / L). With the
// default 0.5% maintenance that is 1/L − 0.5% up to 100x; past 100x it would
// go to zero or below, so it is floored at half the initial margin (exchanges
// cut maintenance margin at their highest leverage tiers, never to zero).
// Spot prices stand in for the perp: basis and slippage are not modelled.

import type { Candle } from "../feed/binance.js";
import type { Dir } from "./prdtJournal.js";

export interface HedgeParams {
  /** PRDT payout multiple (1.9 → a win pays +0.9 stakes). */
  payout: number;
  /** Taker fee per side, as a share of notional (0.0005 = 0.05%). */
  feeRate: number;
  /** Maintenance margin as a share of notional (0.005 = 0.5%). */
  maintenance: number;
  /** Floor on the liquidation distance, as a share of the initial margin 1/L. */
  liqFloorShare: number;
}

export const DEFAULT_HEDGE_PARAMS: HedgeParams = { payout: 1.9, feeRate: 0.0005, maintenance: 0.005, liqFloorShare: 0.5 };

/** Hedge sizes (notional in binary stakes) and leverages in the fixed grid. */
export const HEDGE_SIZES = [0, 0.25, 0.5, 1, 2, 5];
export const LEVERAGES = [5, 10, 25, 50, 100, 400];

/** One fade call with the price path its perp would live through. */
export interface HedgeTrade {
  /** Entry = close time of the signal bar (ms). */
  time: number;
  /** The binary call. The perp goes the other way. */
  bet: Dir;
  /** Binary result as the fade backtest scored it (flat = loss). */
  won: boolean;
  entry: number;
  /** Price at expiry (the 5m close one hold later, as in the backtest). */
  exit: number;
  /** 1m bars over the hold, oldest first. Only high/low are used. */
  path: readonly Pick<Candle, "high" | "low">[];
}

export interface LegResult {
  binary: number;
  perp: number;
  total: number;
  liquidated: boolean;
}

/** Adverse move (share of entry) at which a perp at leverage L is liquidated. */
export function liqDistance(leverage: number, p: HedgeParams = DEFAULT_HEDGE_PARAMS): number {
  return Math.max(1 / leverage - p.maintenance, p.liqFloorShare / leverage);
}

/** Combined P&L of one trade with a perp of notional h stakes at leverage L, opposite the call. */
export function hedgeTrade(t: HedgeTrade, h: number, leverage: number, p: HedgeParams = DEFAULT_HEDGE_PARAMS): LegResult {
  const binary = t.won ? p.payout - 1 : -1;
  if (h === 0) return { binary, perp: 0, total: binary, liquidated: false };
  // The perp is short against an UP call and long against a DOWN call.
  const short = t.bet === "UP";
  const fee = h * p.feeRate;
  const dist = liqDistance(leverage, p);
  for (const b of t.path) {
    const adverse = short ? b.high / t.entry - 1 : 1 - b.low / t.entry;
    if (adverse >= dist) {
      const perp = -h / leverage - fee;
      return { binary, perp, total: binary + perp, liquidated: true };
    }
  }
  const move = (t.exit - t.entry) / t.entry;
  const perp = h * (short ? -move : move) - 2 * fee;
  return { binary, perp, total: binary + perp, liquidated: false };
}

export interface HedgeStats {
  n: number;
  mean: number;
  /** 95% interval on the mean (normal approximation). */
  ciLow: number;
  ciHigh: number;
  sd: number;
  /** Share of trades with combined P&L > 0. */
  posShare: number;
  worst: number;
  /** Worst sum over 10 consecutive trades (chronological). */
  worst10: number;
  liqRate: number;
  /** The perp leg on its own. */
  perpMean: number;
  perpSd: number;
  /** 1 − var(combined) / var(binary alone): share of the binary's variance removed. */
  varCut: number;
}

const meanOf = (xs: readonly number[]): number => (xs.length === 0 ? 0 : xs.reduce((s, x) => s + x, 0) / xs.length);
function sdOf(xs: readonly number[]): number {
  if (xs.length < 2) return 0;
  const m = meanOf(xs);
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}

/** Lowest sum over any `k` consecutive values (the whole sum if fewer than k). */
export function worstRun(xs: readonly number[], k: number): number {
  if (xs.length === 0) return 0;
  if (xs.length <= k) return xs.reduce((s, x) => s + x, 0);
  let sum = 0;
  for (let i = 0; i < k; i++) sum += xs[i]!;
  let worst = sum;
  for (let i = k; i < xs.length; i++) {
    sum += xs[i]! - xs[i - k]!;
    if (sum < worst) worst = sum;
  }
  return worst;
}

/** Stats for one (h, L) over trades in chronological order. */
export function hedgeStats(trades: readonly HedgeTrade[], h: number, leverage: number, p: HedgeParams = DEFAULT_HEDGE_PARAMS): HedgeStats {
  const rs = trades.map((t) => hedgeTrade(t, h, leverage, p));
  const total = rs.map((r) => r.total);
  const perp = rs.map((r) => r.perp);
  const binary = rs.map((r) => r.binary);
  const n = rs.length;
  const mean = meanOf(total);
  const sd = sdOf(total);
  const half = n === 0 ? 0 : (1.96 * sd) / Math.sqrt(n);
  const vb = sdOf(binary) ** 2;
  return {
    n,
    mean,
    ciLow: mean - half,
    ciHigh: mean + half,
    sd,
    posShare: n === 0 ? 0 : total.filter((x) => x > 0).length / n,
    worst: n === 0 ? 0 : Math.min(...total),
    worst10: worstRun(total, 10),
    liqRate: n === 0 ? 0 : rs.filter((r) => r.liquidated).length / n,
    perpMean: meanOf(perp),
    perpSd: sdOf(perp),
    varCut: vb === 0 ? 0 : 1 - sd ** 2 / vb,
  };
}

/** Split chronologically sorted trades into three equal time slices of [from, to]. */
export function thirds<T extends { time: number }>(trades: readonly T[], from: number, to: number): { from: number; trades: T[] }[] {
  const span = (to - from) / 3;
  return [0, 1, 2].map((k) => {
    const a = from + k * span;
    const z = k === 2 ? Infinity : a + span;
    return { from: a, trades: trades.filter((t) => t.time >= a && t.time < z) };
  });
}

/** Mean |move| from entry to expiry: how far a perp leg typically travels in a hold. */
export function meanAbsMove(trades: readonly HedgeTrade[]): number {
  return meanOf(trades.map((t) => Math.abs(t.exit / t.entry - 1)));
}

/** The grid (h × L) in the order the report prints it; h = 0 once (leverage is moot). */
export function gridCells(sizes: readonly number[] = HEDGE_SIZES, levs: readonly number[] = LEVERAGES): { h: number; L: number }[] {
  const out: { h: number; L: number }[] = [];
  for (const h of sizes) {
    if (h === 0) out.push({ h: 0, L: 0 });
    else for (const L of levs) out.push({ h, L });
  }
  return out;
}

const f = (x: number, d = 3): string => (x >= 0 ? " " : "") + x.toFixed(d);
const pc = (x: number, d = 1): string => `${(x * 100).toFixed(d)}%`;
const day = (t: number): string => new Date(t).toISOString().slice(0, 10);
const cellLabel = (c: { h: number; L: number }): string => (c.h === 0 ? "binary alone" : `h=${c.h} @${c.L}x`);

export function formatHedge(
  label: string,
  trades: readonly HedgeTrade[],
  span: { from: number; to: number },
  opts: { params?: HedgeParams; sizes?: readonly number[]; levs?: readonly number[]; missingPaths?: number } = {}
): string {
  const p = opts.params ?? DEFAULT_HEDGE_PARAMS;
  const cells = gridCells(opts.sizes, opts.levs);
  const base = hedgeStats(trades, 0, 1, p);
  const wins = trades.filter((t) => t.won).length;
  const amove = meanAbsMove(trades);
  const lines: string[] = [];
  lines.push(`═══════ Perp hedge on fade calls · ${label} ═══════`);
  lines.push(
    `period ${day(span.from)} → ${day(span.to)} (UTC) · ${trades.length} fade calls · binary win ${pc(trades.length === 0 ? 0 : wins / trades.length)} · payout ${p.payout}x (breakeven ${pc(1 / p.payout)})`
  );
  lines.push(
    `perp opposite each call · fee ${pc(p.feeRate, 2)}/side · maintenance ${pc(p.maintenance, 1)} · liq at max(1/L − mm, ${p.liqFloorShare}/L) · funding ignored (30m hold)`
  );
  lines.push(`liq distance: ${(opts.levs ?? LEVERAGES).map((L) => `${L}x ${pc(liqDistance(L, p), 3)}`).join(" · ")}`);
  if ((opts.missingPaths ?? 0) > 0) lines.push(`(${opts.missingPaths} call(s) had an incomplete 1m path: liquidation checked on the bars that exist)`);
  lines.push("");
  lines.push("All P&L in binary stakes per trade. Δmean = change vs binary alone.");
  lines.push(
    `  ${"".padEnd(16)}${"mean".padStart(8)}${"95% CI".padStart(19)}${"Δmean".padStart(8)}${">0".padStart(7)}${"sd".padStart(7)}${"worst".padStart(8)}${"worst10".padStart(9)}${"liq".padStart(7)}${"perp mean".padStart(11)}${"perp sd".padStart(9)}${"var cut".padStart(9)}`
  );
  for (const c of cells) {
    const s = c.h === 0 ? base : hedgeStats(trades, c.h, c.L, p);
    lines.push(
      `  ${cellLabel(c).padEnd(16)}${f(s.mean, 4).padStart(8)}${`[${f(s.ciLow, 3)},${f(s.ciHigh, 3)}]`.padStart(19)}${f(s.mean - base.mean, 4).padStart(8)}` +
        `${pc(s.posShare).padStart(7)}${s.sd.toFixed(3).padStart(7)}${f(s.worst, 3).padStart(8)}${f(s.worst10, 2).padStart(9)}` +
        `${pc(s.liqRate).padStart(7)}${f(s.perpMean, 4).padStart(11)}${s.perpSd.toFixed(4).padStart(9)}${pc(s.varCut, 2).padStart(9)}`
    );
  }
  lines.push("");
  lines.push("By third of the period: mean per trade (share of trades > 0)");
  const ts = thirds(trades, span.from, span.to);
  lines.push(`  ${"".padEnd(16)}${ts.map((t, k) => `${["oldest", "middle", "newest"][k]} n=${t.trades.length} (${day(t.from)})`.padStart(30)).join("")}`);
  for (const c of cells) {
    lines.push(
      `  ${cellLabel(c).padEnd(16)}${ts
        .map((t) => {
          const s = c.h === 0 ? hedgeStats(t.trades, 0, 1, p) : hedgeStats(t.trades, c.h, c.L, p);
          return `${f(s.mean, 4)} (${pc(s.posShare)})${s.liqRate > 0 ? ` liq ${pc(s.liqRate, 0)}` : ""}`.padStart(30);
        })
        .join("")}`
    );
  }
  lines.push("");
  lines.push("Mechanics");
  lines.push(`  binary alone: mean ${f(base.mean, 4)}, sd ${base.sd.toFixed(3)} per trade`);
  lines.push(`  mean |move| entry → expiry: ${pc(amove, 3)} → a perp of h stakes moves about ${(amove).toFixed(4)} × h stakes per trade`);
  lines.push(`  notional the perp would need to swing 1 stake on a typical move: h ≈ ${amove > 0 ? (1 / amove).toFixed(0) : "∞"}`);
  lines.push("═══════════════════════════════════");
  return lines.join("\n");
}
