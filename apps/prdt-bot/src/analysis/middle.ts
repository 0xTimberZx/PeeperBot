// The "middle" — two binary bets that straddle a price band.
//
// Bet one way first (e.g. UP at E on PRDT). If price then moves in that bet's
// favour by at least g within the first k minutes, bet the OTHER way (DOWN at
// S = the price then, on Speed Markets) for the same expiry. With S above E:
//
//   settle between E and S   both bets win
//   settle at or above S     only the first wins (the second is flat or lost)
//   settle at or below E     only the second wins
//
// Binary bets only: no leverage, no perps. Flat is a loss on either leg.
// Prices come from one 1m feed: entry = the trigger minute's close, the second
// leg's strike = the close of the first minute (1..k after entry) that is g or
// more in the first bet's favour, settle = the close of the expiry minute.
//
// For comparison the same machinery runs the "dip sandwich" already in the
// fade watcher (watch/confidence.ts): there the second bet goes the SAME way as
// the first, after price moved AGAINST it.
//
// A key fact the report leans on: adding the second leg changes the average per
// call by exactly the second leg's own average P&L. Whether the middle "raises
// the average" is therefore just whether that second bet — an opposite bet
// placed after a g move — wins more than 1/payout of the time.

import { wilsonLower } from "./leadLag.js";
import type { Dir } from "./prdtJournal.js";

const MIN = 60_000;

export type Mode = "middle" | "dip";

/** One first bet. `time` = entry, a minute boundary (ms); the entry minute's close is at `time`. */
export interface Call {
  time: number;
  bet: Dir;
}

/** A first bet with the prices it lives through. */
export interface Pair {
  time: number;
  bet: Dir;
  entry: number;
  settle: number;
  /** Closes of minutes 1..path.length after entry (path[0] = close at time + 1m). */
  path: number[];
}

export interface Payouts {
  /** First leg payout multiple (1.85 → a win pays +0.85 stakes). */
  p1: number;
  /** Second leg payout multiple. */
  p2: number;
  /** Second leg stake as a share of the first's (1 = equal). */
  s2: number;
}

export const USER_PAYOUTS: Payouts = { p1: 1.85, p2: 1.757, s2: 1 };
export const KS = [5, 10, 15];
export const GS = [0.001, 0.0015, 0.0025, 0.004];

/**
 * Turn calls into pairs from closes keyed by minute-close time (openTime + 1m).
 * A call is skipped if its entry, its settle, or any of the first `maxK` minutes is missing.
 */
export function buildPairs(
  closeAt: ReadonlyMap<number, number>,
  calls: readonly Call[],
  holdMin = 30,
  maxK = 15
): { pairs: Pair[]; skipped: number } {
  const pairs: Pair[] = [];
  let skipped = 0;
  for (const c of calls) {
    const entry = closeAt.get(c.time);
    const settle = closeAt.get(c.time + holdMin * MIN);
    const path: number[] = [];
    for (let m = 1; m <= maxK; m++) {
      const v = closeAt.get(c.time + m * MIN);
      if (v === undefined) break;
      path.push(v);
    }
    if (entry === undefined || settle === undefined || path.length < maxK) {
      skipped++;
      continue;
    }
    pairs.push({ time: c.time, bet: c.bet, entry, settle, path });
  }
  return { pairs, skipped };
}

export interface SecondLeg {
  /** Minute after entry it was placed (1..k). */
  minute: number;
  bet: Dir;
  strike: number;
}

const opposite = (d: Dir): Dir => (d === "UP" ? "DOWN" : "UP");

/**
 * The second leg, if any: the first minute in 1..k whose close is ≥ g from the
 * entry — in the first bet's favour for a middle (opposite bet), against it
 * for a dip sandwich (same bet).
 */
export function secondLeg(p: Pair, k: number, g: number, mode: Mode = "middle"): SecondLeg | null {
  const sign = p.bet === "UP" ? 1 : -1;
  const want = mode === "middle" ? 1 : -1;
  for (let m = 1; m <= Math.min(k, p.path.length); m++) {
    const px = p.path[m - 1]!;
    const move = (px / p.entry - 1) * sign * want;
    if (move >= g - 1e-12) return { minute: m, bet: mode === "middle" ? opposite(p.bet) : p.bet, strike: px };
  }
  return null;
}

/** Strictly beyond the strike in the bet's direction: flat loses. */
export const wins = (bet: Dir, strike: number, settle: number): boolean => (bet === "UP" ? settle > strike : settle < strike);

export type Outcome = "none" | "both" | "first" | "second" | "neither";

export interface PairResult {
  first: number;
  /** Second leg P&L (0 when it did not trigger). */
  second: number;
  total: number;
  outcome: Outcome;
  firstWon: boolean;
  secondWon: boolean | null;
}

/**
 * Score one pair. `secondSettle` lets the second leg settle on a different
 * price than the first (two platforms, two feeds); default the same.
 */
export function scorePair(p: Pair, leg: SecondLeg | null, pay: Payouts, secondSettle = p.settle): PairResult {
  const firstWon = wins(p.bet, p.entry, p.settle);
  const first = firstWon ? pay.p1 - 1 : -1;
  if (leg === null) return { first, second: 0, total: first, outcome: "none", firstWon, secondWon: null };
  const secondWon = wins(leg.bet, leg.strike, secondSettle);
  const second = pay.s2 * (secondWon ? pay.p2 - 1 : -1);
  const outcome: Outcome = firstWon && secondWon ? "both" : firstWon ? "first" : secondWon ? "second" : "neither";
  return { first, second, total: first + second, outcome, firstWon, secondWon };
}

export interface MeanCI {
  n: number;
  mean: number;
  lo: number;
  hi: number;
}

export function meanCI(xs: readonly number[]): MeanCI {
  const n = xs.length;
  if (n === 0) return { n, mean: 0, lo: 0, hi: 0 };
  const mean = xs.reduce((s, x) => s + x, 0) / n;
  const sd = n < 2 ? 0 : Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1));
  const half = (1.96 * sd) / Math.sqrt(n);
  return { n, mean, lo: mean - half, hi: mean + half };
}

/** Wilson 95% interval for wins / n. */
export function wilson(wins: number, n: number): { lo: number; hi: number } {
  if (n === 0) return { lo: 0, hi: 0 };
  return { lo: wilsonLower(wins, n), hi: 1 - wilsonLower(n - wins, n) };
}

export interface Cell {
  k: number;
  g: number;
  calls: number;
  triggers: number;
  both: number;
  onlyFirst: number;
  onlySecond: number;
  neither: number;
  /** First bet alone, over all calls. */
  firstAlone: MeanCI;
  /** First + second, over all calls (second counts 0 where it did not trigger). */
  pair: MeanCI;
  /** Pair − first alone over all calls = the second leg's P&L (0 if none). */
  delta: MeanCI;
  /** Over triggered calls only. */
  trigFirst: MeanCI;
  trigPair: MeanCI;
  secondWins: number;
  secondRate: number;
  secondLo: number;
  secondHi: number;
}

export function cellStats(pairs: readonly Pair[], k: number, g: number, pay: Payouts, mode: Mode = "middle"): Cell {
  const first: number[] = [];
  const total: number[] = [];
  const delta: number[] = [];
  const tFirst: number[] = [];
  const tPair: number[] = [];
  const count = { both: 0, first: 0, second: 0, neither: 0 };
  let triggers = 0;
  let secondWins = 0;
  for (const p of pairs) {
    const leg = secondLeg(p, k, g, mode);
    const r = scorePair(p, leg, pay);
    first.push(r.first);
    total.push(r.total);
    delta.push(r.second);
    if (leg === null) continue;
    triggers++;
    tFirst.push(r.first);
    tPair.push(r.total);
    if (r.secondWon === true) secondWins++;
    if (r.outcome !== "none") count[r.outcome]++;
  }
  const w = wilson(secondWins, triggers);
  return {
    k,
    g,
    calls: pairs.length,
    triggers,
    both: count.both,
    onlyFirst: count.first,
    onlySecond: count.second,
    neither: count.neither,
    firstAlone: meanCI(first),
    pair: meanCI(total),
    delta: meanCI(delta),
    trigFirst: meanCI(tFirst),
    trigPair: meanCI(tPair),
    secondWins,
    secondRate: triggers === 0 ? 0 : secondWins / triggers,
    secondLo: w.lo,
    secondHi: w.hi,
  };
}

/** Small deterministic PRNG (mulberry32) so noise runs are reproducible. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export interface NoiseCell {
  /** Settle-price gap half-width, as a share of price. */
  d: number;
  kind: "uniform" | "adverse";
  triggers: number;
  /** Share of triggered pairs where both win. */
  bothRate: number;
  /** Of the pairs that are "both win" on one price, the share still both-win with the gap. */
  retained: number;
  secondRate: number;
  /** Mean pair P&L over triggered calls. */
  trigPairMean: number;
}

/**
 * The two platforms settle on different prices. A fixed offset between the
 * feeds cancels (each leg's strike and settle come from the same feed), so what
 * matters is how the gap MOVES between the second bet and expiry.
 *   uniform  the second leg settles on settle × (1 + u), u uniform in [−d, d],
 *            independent per pair (`draws` draws per triggered pair).
 *   adverse  the second leg's settle is moved d AGAINST the second bet: the
 *            "both win" band is d narrower on every pair.
 */
export function noiseCell(
  pairs: readonly Pair[],
  k: number,
  g: number,
  pay: Payouts,
  d: number,
  kind: "uniform" | "adverse" = "uniform",
  draws = 200,
  seed = 1
): NoiseCell {
  const r = rng(seed);
  let n = 0;
  let both = 0;
  let base = 0;
  let kept = 0;
  let second = 0;
  let sum = 0;
  let triggers = 0;
  for (const p of pairs) {
    const leg = secondLeg(p, k, g, "middle");
    if (leg === null) continue;
    triggers++;
    const wasBoth = scorePair(p, leg, pay).outcome === "both";
    const reps = d === 0 || kind === "adverse" ? 1 : draws;
    for (let i = 0; i < reps; i++) {
      const u = d === 0 ? 0 : kind === "adverse" ? (leg.bet === "UP" ? -d : d) : (2 * r() - 1) * d;
      const res = scorePair(p, leg, pay, p.settle * (1 + u));
      n++;
      if (res.outcome === "both") both++;
      if (wasBoth) {
        base++;
        if (res.outcome === "both") kept++;
      }
      if (res.secondWon === true) second++;
      sum += res.total;
    }
  }
  return {
    d,
    kind,
    triggers,
    bothRate: n === 0 ? 0 : both / n,
    retained: base === 0 ? 0 : kept / base,
    secondRate: n === 0 ? 0 : second / n,
    trigPairMean: n === 0 ? 0 : sum / n,
  };
}

/** Split chronologically into three equal time slices of [from, to]. */
export function thirdsOf<T extends { time: number }>(xs: readonly T[], from: number, to: number): T[][] {
  const span = (to - from) / 3;
  return [0, 1, 2].map((i) => {
    const a = from + i * span;
    const z = i === 2 ? Infinity : a + span;
    return xs.filter((x) => x.time >= a && x.time < z);
  });
}

/** Clock calls: every `everyMin` minutes on the clock in [from, to), all with bet `bet`. */
export function clockCalls(from: number, to: number, bet: Dir, everyMin = 30): Call[] {
  const step = everyMin * MIN;
  const out: Call[] = [];
  for (let t = Math.ceil(from / step) * step; t < to; t += step) out.push({ time: t, bet });
  return out;
}

// ───────────────────────── report ─────────────────────────

const f = (x: number, d = 3): string => (x >= 0 ? "+" : "") + x.toFixed(d);
const pc = (x: number, d = 1): string => `${(x * 100).toFixed(d)}%`;
const day = (t: number): string => new Date(t).toISOString().slice(0, 10);
const ci = (m: MeanCI, d = 3): string => `${f(m.mean, d)} [${f(m.lo, d)},${f(m.hi, d)}]`;

function verdict(c: Cell, be: number): string {
  if (c.triggers === 0) return "";
  if (c.delta.lo > 0) return "RAISES";
  if (c.delta.hi < 0) return "LOWERS";
  return c.secondLo > be ? "RAISES?" : c.delta.mean > 0 ? "≈ (up, not proven)" : "≈ (down, not proven)";
}

export interface FormatOpts {
  label: string;
  from: number;
  to: number;
  skipped: number;
  ks?: readonly number[];
  gs?: readonly number[];
  /** Price used to express a relative gap in dollars, e.g. the last close. */
  refPrice: number;
  /** Platform settle-gap half-widths to try, in dollars (converted at refPrice for this symbol). */
  noiseDollars?: readonly number[];
  /** BTC price the dollar gaps were seen at, to convert to a share for other symbols. */
  noiseRefBtc?: number;
}

export function formatMiddle(pairs: readonly Pair[], o: FormatOpts): string {
  const ks = o.ks ?? KS;
  const gs = o.gs ?? GS;
  const L: string[] = [];
  const main = USER_PAYOUTS;
  const be2 = 1 / main.p2;
  const thirds = thirdsOf(pairs, o.from, o.to);
  L.push(`═══════ Middle (opposite second bet after a favourable move) · ${o.label} ═══════`);
  L.push(
    `period ${day(o.from)} → ${day(o.to)} (UTC) · ${pairs.length} first bets` +
      (o.skipped > 0 ? ` · ${o.skipped} skipped (1m bars missing at entry, settle or in the first 15m)` : "") +
      ` · 30m expiry · flat = loss`
  );
  if (pairs.length === 0) {
    L.push("no calls");
    return L.join("\n");
  }
  const firstWin = pairs.filter((p) => wins(p.bet, p.entry, p.settle)).length;
  const fw = wilson(firstWin, pairs.length);
  L.push(`first bet alone wins ${pc(firstWin / pairs.length)} [${pc(fw.lo)}, ${pc(fw.hi)}] (breakeven at 1.85x: ${pc(1 / 1.85)})`);
  L.push("");
  L.push(`Payout ${main.p1}x first / ${main.p2}x second, equal stakes. P&L in first-bet stakes. Second leg breakeven ${pc(be2)}.`);
  L.push("  trig = calls where the second leg fired. split = both / only first / only second (/ neither) as share of triggered.");
  L.push("  Δ/call = pair minus first alone, averaged over ALL calls = the second leg's own P&L (0 when it did not fire).");
  L.push(
    `  ${"k".padStart(3)} ${"g".padStart(6)}${"trig".padStart(7)}  ${"split both/1st/2nd".padEnd(22)}${"2nd wins [Wilson 95%]".padEnd(29)}` +
      `${"first alone / call".padEnd(27)}${"pair / call".padEnd(27)}${"Δ / call".padEnd(27)}${"pair / triggered".padEnd(17)}verdict`
  );
  for (const k of ks) {
    for (const g of gs) {
      const c = cellStats(pairs, k, g, main);
      const t = c.triggers || 1;
      L.push(
        `  ${String(k).padStart(3)} ${pc(g, 2).padStart(6)}${pc(c.triggers / c.calls).padStart(7)}  ` +
          `${`${pc(c.both / t, 0)}/${pc(c.onlyFirst / t, 0)}/${pc(c.onlySecond / t, 0)}${c.neither > 0 ? `/${pc(c.neither / t, 0)}` : ""}`.padEnd(22)}` +
          `${`${pc(c.secondRate)} [${pc(c.secondLo)},${pc(c.secondHi)}] n=${c.triggers}`.padEnd(29)}` +
          `${ci(c.firstAlone).padEnd(27)}${ci(c.pair).padEnd(27)}${ci(c.delta).padEnd(27)}${f(c.trigPair.mean).padEnd(17)}${verdict(c, be2)}`
      );
    }
  }

  L.push("");
  L.push("Other payouts / stakes: Δ / call [95% CI] (negative = the middle lowers the average)");
  const variants: { name: string; pay: Payouts }[] = [
    { name: "1.85/1.757 half 2nd", pay: { ...main, s2: 0.5 } },
    { name: "1.9/1.9 equal", pay: { p1: 1.9, p2: 1.9, s2: 1 } },
    { name: "1.9/1.9 half 2nd", pay: { p1: 1.9, p2: 1.9, s2: 0.5 } },
  ];
  L.push(`  ${"k".padStart(3)} ${"g".padStart(6)}  ${variants.map((v) => v.name.padEnd(28)).join("")}first alone @1.9`);
  for (const k of ks) {
    for (const g of gs) {
      const cells = variants.map((v) => cellStats(pairs, k, g, v.pay));
      L.push(`  ${String(k).padStart(3)} ${pc(g, 2).padStart(6)}  ${cells.map((c) => ci(c.delta).padEnd(28)).join("")}${ci(cells[1]!.firstAlone)}`);
    }
  }

  L.push("");
  L.push(`By third (1.85/1.757 equal): second leg win rate (n) · Δ / call — need > ${pc(be2)} in every third`);
  L.push(`  ${"k".padStart(3)} ${"g".padStart(6)}  ${thirds.map((t, i) => `${["oldest", "middle", "newest"][i]} (${t.length} calls)`.padEnd(32)).join("")}`);
  for (const k of ks) {
    for (const g of gs) {
      const cs = thirds.map((t) => cellStats(t, k, g, main));
      L.push(
        `  ${String(k).padStart(3)} ${pc(g, 2).padStart(6)}  ${cs.map((c) => `${pc(c.secondRate)} (${c.triggers}) · ${f(c.delta.mean)}`.padEnd(32)).join("")}`
      );
    }
  }
  L.push(`  first bet alone by third: ${thirds.map((t) => (t.length === 0 ? "—" : pc(t.filter((p) => wins(p.bet, p.entry, p.settle)).length / t.length))).join(" / ")}`);

  L.push("");
  L.push("For comparison — the dip sandwich (same-way second bet after an ADVERSE move), 1.85/1.757 equal:");
  for (const [k, g] of [[15, 0.002], [10, 0.0015], [15, 0.0025]] as const) {
    const c = cellStats(pairs, k, g, main, "dip");
    L.push(
      `  k=${k} g=${pc(g, 2)}: fires ${pc(c.triggers / c.calls)} · 2nd wins ${pc(c.secondRate)} [${pc(c.secondLo)},${pc(c.secondHi)}] n=${c.triggers} · Δ / call ${ci(c.delta)}`
    );
  }

  const dollars = o.noiseDollars ?? [25, 50];
  const refBtc = o.noiseRefBtc ?? 46_500;
  L.push("");
  L.push(
    `Two platforms, two settle prices (d = $X at BTC ${refBtc.toLocaleString("en-US")}, as a share of price; 1.85/1.757 equal). A fixed offset between the feeds cancels;`
  );
  L.push("  what counts is how the gap moves between the second bet and expiry. Cell: both-win share / share of one-feed 'both' pairs still both / 2nd win / pair P&L per triggered call.");
  L.push(`  median band (second strike − entry) at ref price ${o.refPrice.toFixed(2)}: ${gs.map((g) => `g ${pc(g, 2)} ≈ ${(o.refPrice * g).toFixed(o.refPrice > 1000 ? 0 : 2)}`).join(" · ")}`);
  const cols: { label: string; d: number; kind: "uniform" | "adverse" }[] = [
    { label: "one feed", d: 0, kind: "uniform" },
    ...dollars.map((x) => ({ label: `random ±$${x}`, d: x / refBtc, kind: "uniform" as const })),
    ...dollars.map((x) => ({ label: `adverse $${x}`, d: x / refBtc, kind: "adverse" as const })),
  ];
  L.push(`  ${"k".padStart(3)} ${"g".padStart(6)}  ${cols.map((c) => c.label.padEnd(26)).join("")}`);
  for (const k of ks) {
    for (const g of gs) {
      const cs = cols.map((c) => noiseCell(pairs, k, g, main, c.d, c.kind));
      L.push(
        `  ${String(k).padStart(3)} ${pc(g, 2).padStart(6)}  ${cs
          .map((c) => `${pc(c.bothRate, 0)}/${pc(c.retained, 0)}/${pc(c.secondRate, 0)}/${f(c.trigPairMean, 2)}`.padEnd(26))
          .join("")}`
      );
    }
  }
  L.push("═══════════════════════════════════");
  return L.join("\n");
}
