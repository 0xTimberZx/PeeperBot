// One wallet spamming one direction on Speed Markets while losing most of it.
//
// Definition (fixed before looking at results): within the last W, one wallet
// has ≥ N settled short bets (expiry ≤ 15 min) on the same side, that side is
// ≥ 80% of its settled short bets, and it won between 1/5 and 1/3 of them.
// An event fires when a wallet enters that state (checked each time one of its
// bets settles), then not again for that wallet and side for W.
//
// The same function serves the live tracker and the history test, so what is
// tested is what is tracked. Wallets are anonymous keys and never reported.

import { bars5, betResult, bucket, isShort, slices, type BetSide, type Bucket, type ScoredBet } from "./speedBursts.js";
import type { Candle } from "../feed/binance.js";

const MIN = 60_000;
const BAR = 5 * MIN;

export interface SpamParams {
  windowMs: number;
  minBets: number;
  /** Share of the wallet's settled short bets that must be on the one side. */
  minShare: number;
  minWinRate: number;
  maxWinRate: number;
}

export const DEFAULT_SPAM_PARAMS: SpamParams = { windowMs: 120 * MIN, minBets: 5, minShare: 0.8, minWinRate: 1 / 5, maxWinRate: 1 / 3 };

export interface SpamEvent {
  /** When the settling bet put the wallet in the state (ms). */
  time: number;
  side: BetSide;
  wins: number;
  bets: number;
  /** Anonymous key: for matching only, never printed. */
  wallet: number;
}

const EPS = 1e-9;

export function spamEvents(bets: readonly ScoredBet[], p: SpamParams = DEFAULT_SPAM_PARAMS): SpamEvent[] {
  const byWallet = new Map<number, ScoredBet[]>();
  for (const b of bets) {
    if (b.lost === null || !isShort(b)) continue;
    const g = byWallet.get(b.wallet);
    if (g) g.push(b);
    else byWallet.set(b.wallet, [b]);
  }
  const out: SpamEvent[] = [];
  for (const [wallet, g] of byWallet) {
    if (g.length < p.minBets) continue;
    g.sort((a, b) => a.strikeTime - b.strikeTime);
    const on: Record<BetSide, boolean> = { UP: false, DOWN: false };
    const fired: Record<BetSide, number> = { UP: -Infinity, DOWN: -Infinity };
    let lo = 0;
    for (let i = 0; i < g.length; i++) {
      const t = g[i]!.strikeTime;
      // Bets settling at the same instant are judged together.
      if (g[i + 1]?.strikeTime === t) continue;
      while (g[lo]!.strikeTime <= t - p.windowMs) lo++;
      const win = g.slice(lo, i + 1);
      for (const side of ["UP", "DOWN"] as BetSide[]) {
        const mine = win.filter((b) => b.direction === side);
        const wins = mine.filter((b) => b.lost === false).length;
        const rate = wins / mine.length;
        const met = mine.length >= p.minBets && mine.length / win.length >= p.minShare - EPS && rate >= p.minWinRate - EPS && rate <= p.maxWinRate + EPS;
        if (met && !on[side] && t - fired[side] >= p.windowMs) {
          out.push({ time: t, side, wins, bets: mine.length, wallet });
          fired[side] = t;
        }
        on[side] = met;
      }
    }
  }
  return out.sort((a, b) => a.time - b.time);
}

export interface SpamRow {
  hold: number;
  /** Bet with the wallet's side (the move turns back). */
  withSide: Bucket;
  /** Bet against it (the move carries on). */
  against: Bucket;
  halvesWith: Bucket[];
  halvesAgainst: Bucket[];
  thirdsWith: Bucket[];
  thirdsAgainst: Bucket[];
}

export const SPAM_HOLDS = [15, 30, 60, 120];

/** Score both ways of trading the events: entry at the first 5m close at or after each. One trade per side per bar. */
export function scoreSpam(events: readonly SpamEvent[], candles5m: readonly Candle[], start: number, end: number, holds = SPAM_HOLDS): SpamRow[] {
  const b = bars5(candles5m);
  const seen = new Set<string>();
  const trades = events
    .map((e) => ({ entry: Math.ceil(e.time / BAR) * BAR, side: e.side }))
    .filter((t) => {
      const k = `${t.side}:${t.entry}`;
      return seen.has(k) ? false : (seen.add(k), true);
    });
  const flip = (s: BetSide): BetSide => (s === "UP" ? "DOWN" : "UP");
  return holds.map((hold) => {
    const w = (x: typeof trades): Bucket => bucket(x.map((t) => betResult(b, t.side, t.entry, hold)));
    const a = (x: typeof trades): Bucket => bucket(x.map((t) => betResult(b, flip(t.side), t.entry, hold)));
    const h = slices(trades, start, end, 2);
    const th = slices(trades, start, end, 3);
    return { hold, withSide: w(trades), against: a(trades), halvesWith: h.map(w), halvesAgainst: h.map(a), thirdsWith: th.map(w), thirdsAgainst: th.map(a) };
  });
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
const cell = (x: Bucket): string => (x.n === 0 ? "—" : `${pct(x.rate)} (${pct(x.floor)}) n=${x.n}`);

export function formatSpamRows(label: string, events: readonly SpamEvent[], rows: readonly SpamRow[], be: number): string {
  const L = [`── ${label} · ${events.length} events (UP ${events.filter((e) => e.side === "UP").length} · DOWN ${events.filter((e) => e.side === "DOWN").length}) ──`];
  for (const r of rows) {
    for (const [name, all, h, t] of [
      ["with wallet   ", r.withSide, r.halvesWith, r.thirdsWith],
      ["against wallet", r.against, r.halvesAgainst, r.thirdsAgainst],
    ] as const) {
      const pass = [...h, ...t].every((x) => x.n > 0 && x.floor > be);
      L.push(`  ${name} H=${String(r.hold).padStart(3)}m  ${cell(all).padEnd(25)} halves ${h.map(cell).join(" | ")}  thirds ${t.map(cell).join(" | ")}${pass ? "  PASS" : ""}`);
    }
  }
  return L.join("\n");
}

/** Alert text. Says what the flow is doing, never who. */
export function formatSpamEvent(asset: string, e: SpamEvent, p: SpamParams = DEFAULT_SPAM_PARAMS): string {
  return (
    `👀 Speed Markets · ${asset}\n` +
    `One trader keeps betting ${e.side} and is mostly losing: ${e.wins} of ${e.bets} won in the last ${p.windowMs / (60 * MIN)}h.\n` +
    `For tracking only: in past data this was not a proven signal for where ${asset} goes next.`
  );
}
