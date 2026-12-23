// A rough "survival gauge" for an open leverage position: the chance price does
// NOT reach its rough liquidation level before the end of the next major
// session open (Asia 00:00 UTC, London 08:00, New York 09:30 local time) plus
// its first hour, when moves tend to be biggest.
//
// Model: price as a driftless random walk with the recent per-minute volatility,
// boosted by SESSION_BOOST for the hour after the open. The chance a random walk
// touches a level d away within time T is 2·(1 − Φ(d / (σ√T))), so survival is
// 2·Φ(d / (σ√T)) − 1. It ignores fees, funding and the exchange's real margin
// rules, and fat tails make it optimistic: it is a gauge, not a promise. Each
// reading is also logged privately so its calibration can be checked later.

import { boundaryAt } from "./vaBreakout.js";
import type { Candle } from "../feed/binance.js";

const MIN = 60_000;
const FIVE = 5 * MIN;

/** How much bigger moves are in the first hour after a session open (from the post-expiry study: ~1.4×). */
export const SESSION_BOOST = 1.4;

export type SessionOpen = "asia" | "london" | "nyopen";
export const SESSION_NAME: Record<SessionOpen, string> = { asia: "Asia open (00:00 UTC)", london: "London open", nyopen: "New York open" };

/** The next major session open strictly after `now` (searches 3 days ahead). */
export function nextSessionOpen(now: number): { session: SessionOpen; at: number } | null {
  let t = Math.floor(now / FIVE) * FIVE + FIVE;
  for (let i = 0; i < (3 * 86_400_000) / FIVE; i++, t += FIVE) {
    const b = boundaryAt(t);
    if (b === "asia" || b === "london" || b === "nyopen") return { session: b, at: t };
  }
  return null;
}

/** Standard normal CDF (Abramowitz–Stegun 7.1.26, |error| < 1.5e-7). */
export function normCdf(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/** Per-minute volatility (stdev of 1m log returns) from consecutive bars; null with too few. */
export function perMinuteVol(bars: readonly Candle[]): number | null {
  const s = [...bars].sort((a, b) => a.openTime - b.openTime);
  const r: number[] = [];
  for (let i = 1; i < s.length; i++) if (s[i]!.openTime - s[i - 1]!.openTime === MIN && s[i - 1]!.close > 0) r.push(Math.log(s[i]!.close / s[i - 1]!.close));
  if (r.length < 60) return null;
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  return Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1));
}

export interface Gauge {
  /** Chance the rough liquidation level is not touched by `until`. */
  survival: number;
  session: SessionOpen;
  sessionAt: number;
  /** End of the window: one hour after the open. */
  until: number;
  /** Distance to the rough liquidation level, as a fraction of price. */
  distance: number;
}

/** Survival through the next session open + 1h, from the current price and recent volatility. */
export function survivalGauge(opts: { price: number; liq: number; sigmaPerMin: number; now: number }): Gauge | null {
  const next = nextSessionOpen(opts.now);
  if (next === null || !(opts.price > 0) || !(opts.sigmaPerMin > 0)) return null;
  const until = next.at + 60 * MIN;
  const distance = Math.abs(Math.log(opts.liq / opts.price));
  const before = Math.max(0, (next.at - opts.now) / MIN);
  const variance = opts.sigmaPerMin ** 2 * (before + SESSION_BOOST ** 2 * 60);
  const survival = Math.max(0, Math.min(1, 2 * normCdf(distance / Math.sqrt(variance)) - 1));
  return { survival, session: next.session, sessionAt: next.at, until, distance };
}

/** How a logged reading turned out: did price touch the level by `until`? */
export function touched(side: "LONG" | "SHORT", liq: number, bars: readonly Candle[], from: number, until: number): boolean | null {
  const span = bars.filter((b) => b.openTime >= from && b.openTime < until);
  if (span.length === 0) return null;
  return side === "LONG" ? span.some((b) => b.low <= liq) : span.some((b) => b.high >= liq);
}

export interface GaugeRecord {
  ts: number;
  asset: string;
  side: "LONG" | "SHORT";
  leverage: number;
  entry: number;
  liq: number;
  price: number;
  survival: number;
  session: SessionOpen;
  until: number;
}

/** Calibration of resolved readings: predicted vs actual survival, by bucket, plus the Brier score. */
export function calibration(rows: readonly { survival: number; survived: boolean }[]): {
  n: number;
  brier: number | null;
  buckets: { label: string; n: number; predicted: number; actual: number }[];
} {
  const edges = [0, 0.5, 0.7, 0.85, 0.95, 1.0001];
  const labels = ["under 50%", "50–70%", "70–85%", "85–95%", "95%+"];
  const buckets = labels.map((label, i) => {
    const b = rows.filter((r) => r.survival >= edges[i]! && r.survival < edges[i + 1]!);
    return {
      label,
      n: b.length,
      predicted: b.length === 0 ? 0 : b.reduce((a, r) => a + r.survival, 0) / b.length,
      actual: b.length === 0 ? 0 : b.filter((r) => r.survived).length / b.length,
    };
  });
  const brier = rows.length === 0 ? null : rows.reduce((a, r) => a + (r.survival - (r.survived ? 1 : 0)) ** 2, 0) / rows.length;
  return { n: rows.length, brier, buckets };
}
