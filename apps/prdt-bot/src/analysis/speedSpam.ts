// One wallet spamming one direction on Speed Markets while losing most of it.
//
// Definition: within the last W, one wallet has ≥ N settled short bets (expiry
// ≤ 15 min) on the same side, that side is ≥ 80% of its settled short bets, and
// it won between 1/4 and 1/3 of them. Short runs count too: with 2 to 4 bets,
// a scoreboard of 0 or 1 won (0/2, 0/3, 0/4, 1/3, 1/4) is enough (1/2 isn't).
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
  /** Runs of up to this many bets have no lower bound on wins (0/3 and 0/4 count). 0 = off. */
  noFloorUpTo?: number;
  /** History only: runs longer than this do not count (with minBets = maxBets, one exact scoreboard). Unset = no cap. */
  maxBets?: number;
}

export const DEFAULT_SPAM_PARAMS: SpamParams = { windowMs: 120 * MIN, minBets: 2, minShare: 0.8, minWinRate: 1 / 4, maxWinRate: 1 / 3, noFloorUpTo: 4 };

export interface SpamEvent {
  /** When the settling bet put the wallet in the state (ms). */
  time: number;
  side: BetSide;
  wins: number;
  bets: number;
  /** When the first of those bets was placed: the start of the spree (ms). */
  since: number;
  /** Anonymous key: for matching only, never printed. */
  wallet: number;
  /** Set for a "losing right now" event: how many of the bets are still running. */
  running?: number;
}

// ── Before expiry: a losing run still in progress ─────────────────────────────
//
// Bets still running are judged by the live price (OKX now vs OKX when placed).
// A wallet is flagged when, within the window, its bets on one side have no win,
// at least RUNNING_MIN of them are lost or losing right now, at least one is
// still running, and none of the running ones is ahead.

export type LiveState = "won" | "lost" | "losing" | "winning" | "unknown";
export interface LiveBet {
  wallet: number;
  direction: BetSide;
  createdAt: number;
  strikeTime: number;
  state: LiveState;
}
export const RUNNING_MIN = 3;

export function runningLosers(bets: readonly LiveBet[], now: number, p: SpamParams = DEFAULT_SPAM_PARAMS, min = RUNNING_MIN): SpamEvent[] {
  const byWallet = new Map<number, LiveBet[]>();
  for (const b of bets) {
    if (b.createdAt > now || b.strikeTime <= now - p.windowMs) continue;
    const g = byWallet.get(b.wallet);
    if (g) g.push(b);
    else byWallet.set(b.wallet, [b]);
  }
  const out: SpamEvent[] = [];
  for (const [wallet, g] of byWallet) {
    for (const side of ["UP", "DOWN"] as BetSide[]) {
      const mine = g.filter((b) => b.direction === side && b.state !== "unknown");
      const n = (k: LiveState) => mine.filter((b) => b.state === k).length;
      const bad = n("lost") + n("losing");
      const share = mine.length / Math.max(1, g.filter((b) => b.state !== "unknown").length);
      if (n("won") === 0 && n("winning") === 0 && n("losing") >= 1 && bad >= min && share >= p.minShare - EPS) {
        out.push({ time: now, side, wins: 0, bets: bad, since: Math.min(...mine.map((b) => b.createdAt)), wallet, running: n("losing") });
      }
    }
  }
  return out;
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
        const floor = mine.length <= (p.noFloorUpTo ?? 0) ? 0 : p.minWinRate;
        const met = mine.length >= p.minBets && mine.length <= (p.maxBets ?? Infinity) && mine.length / win.length >= p.minShare - EPS && rate >= floor - EPS && rate <= p.maxWinRate + EPS;
        if (met && !on[side] && t - fired[side] >= p.windowMs) {
          out.push({ time: t, side, wins, bets: mine.length, since: Math.min(...mine.map((b) => b.createdAt)), wallet });
          fired[side] = t;
        }
        on[side] = met;
      }
    }
  }
  return out.sort((a, b) => a.time - b.time);
}

/** A labelled rule for the short-run history test. */
export interface SpamRule {
  label: string;
  p: SpamParams;
}

/**
 * The rules `speedspam --history --short-runs` scores, for a window:
 * the live default; each short-run scoreboard on its own (exactly k bets, exactly j won,
 * when the bet that makes it settles); and the old 5+ band 1/4–1/3 for comparison.
 */
export function shortRunRules(windowMs: number, base: SpamParams = DEFAULT_SPAM_PARAMS): SpamRule[] {
  const live: SpamParams = { ...base, windowMs };
  const exact = (j: number, k: number): SpamRule => ({
    label: `exactly ${j}/${k}`,
    p: { ...live, minBets: k, maxBets: k, minWinRate: j / k, maxWinRate: j / k, noFloorUpTo: 0 },
  });
  return [
    { label: "live default (0–1 of 3–4, or 1/4–1/3 of 5+)", p: live },
    exact(0, 3),
    exact(1, 3),
    exact(0, 4),
    exact(1, 4),
    { label: "old 5+ band 1/4–1/3", p: { ...live, minBets: 5, noFloorUpTo: 0, maxBets: undefined } },
  ];
}

/** Alerts per UTC calendar day from `start` to `end`, quiet days included: median, busiest, and days with any. */
export function alertsPerDay(events: readonly Pick<SpamEvent, "time">[], start: number, end: number): { days: number; median: number; busiest: number; busiestDay: string; activeDays: number; mean: number } {
  const D = 86_400_000;
  const d0 = Math.floor(start / D);
  const days = Math.max(1, Math.ceil(end / D) - d0);
  const per = new Array<number>(days).fill(0);
  for (const e of events) {
    const i = Math.floor(e.time / D) - d0;
    if (i >= 0 && i < days) per[i]!++;
  }
  const sorted = [...per].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const busiest = sorted[sorted.length - 1]!;
  const bi = per.indexOf(busiest);
  return { days, median, busiest, busiestDay: new Date((d0 + bi) * D).toISOString().slice(0, 10), activeDays: per.filter((x) => x > 0).length, mean: events.length / days };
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

/** A win-rate band for the history test. */
export interface WinBand {
  label: string;
  lo: number;
  hi: number;
}

const frac = (x: string): number => {
  const [a, b] = x.split("/");
  const v = b === undefined ? Number(a) : Number(a) / Number(b);
  if (!Number.isFinite(v) || v < 0 || v > 1) throw new Error(`bad win rate "${x}"`);
  return v;
};

/** "1/4-1/3,<1/4" → bands. "a-b" includes both ends; "<b" is under b. */
export function parseBands(s: string): WinBand[] {
  return s
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x.length > 0)
    .map((x) => {
      if (x.startsWith("<")) return { label: `won under ${x.slice(1)} (for comparison)`, lo: 0, hi: frac(x.slice(1)) - 1e-6 };
      const [a, b] = x.split("-");
      if (b === undefined) throw new Error(`bad band "${x}": use lo-hi or <hi`);
      const [lo, hi] = [frac(a!), frac(b)];
      if (lo > hi) throw new Error(`bad band "${x}": lo > hi`);
      return { label: `won ${a}–${b}`, lo, hi };
    });
}

export interface ControlRow {
  hold: number;
  up: Bucket;
  down: Bucket;
  halvesUp: Bucket[];
  halvesDown: Bucket[];
  thirdsUp: Bucket[];
  thirdsDown: Bucket[];
}

/**
 * No-event control: `count` 5m closes drawn at random (seeded, repeatable) from [start, end),
 * leaving out any within `gapMs` of an event; each scored UP and DOWN with the same holds.
 */
export function controlRows(events: readonly Pick<SpamEvent, "time">[], candles5m: readonly Candle[], start: number, end: number, gapMs: number, count: number, seed = 1, holds = SPAM_HOLDS): ControlRow[] {
  const b = bars5(candles5m);
  const near = events.map((e) => Math.ceil(e.time / BAR) * BAR).sort((x, y) => x - y);
  const clear = (t: number): boolean => {
    let lo = 0;
    let hi = near.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (near[m]! < t - gapMs) lo = m + 1;
      else hi = m;
    }
    return lo >= near.length || near[lo]! > t + gapMs;
  };
  const pool = b.times.filter((t) => t >= start && t < end && clear(t));
  let x = seed >>> 0 || 1;
  const rnd = (): number => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 2 ** 32;
  };
  const picks = pool.length === 0 ? [] : Array.from({ length: count }, () => ({ entry: pool[Math.floor(rnd() * pool.length)]! }));
  return holds.map((hold) => {
    const f = (side: BetSide) => (xs: readonly { entry: number }[]): Bucket => bucket(xs.map((t) => betResult(b, side, t.entry, hold)));
    const h = slices(picks, start, end, 2);
    const th = slices(picks, start, end, 3);
    return { hold, up: f("UP")(picks), down: f("DOWN")(picks), halvesUp: h.map(f("UP")), halvesDown: h.map(f("DOWN")), thirdsUp: th.map(f("UP")), thirdsDown: th.map(f("DOWN")) };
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
  if (e.running !== undefined) {
    const done = e.bets - e.running;
    return (
      `🔴 Speed Markets · ${asset} · losing right now\n` +
      `One trader has ${e.bets} ${e.side} bets going wrong: ${done > 0 ? `${done} lost, ` : ""}${e.running} still running and behind (live price), none ahead.\n` +
      `Early warning, before they settle. For tracking only: not a proven signal for where ${asset} goes next.`
    );
  }
  return (
    `👀 Speed Markets · ${asset}\n` +
    `One trader keeps betting ${e.side} and is mostly losing: ${e.wins} of ${e.bets} won in the last ${p.windowMs / (60 * MIN)}h.\n` +
    `For tracking only: in past data this was not a proven signal for where ${asset} goes next.`
  );
}

// ── After the alert: has the move against the trader run out? ────────────────
//
// Start price = BTC when the spree began. The "run" is how far price has gone
// against the trader's side since then (DOWN bets → up). For `periodMs` after
// the alert, on 1m closes:
//   fading    price has given back ≥ `fadeShare` of the run from its furthest point
//   resumed   after a fade, price goes past that furthest point again
//   returned  price is back at the start price
//   ended     the period is over without a return

export interface FollowParams {
  periodMs: number;
  fadeShare: number;
  /** Runs smaller than this (fraction of price) are noise: nothing to follow. */
  minRun: number;
}

export const DEFAULT_FOLLOW_PARAMS: FollowParams = { periodMs: 120 * MIN, fadeShare: 1 / 3, minRun: 0.001 };

export type FollowStage = "fading" | "resumed" | "returned" | "ended";

export interface FollowStep {
  stage: FollowStage;
  time: number;
  price: number;
  start: number;
  /** Furthest price against the trader up to this step. */
  extreme: number;
}

/** Steps in order, from 1m bars covering the spree start to now. Each stage at most once; returned / ended is last. */
export function followSteps(e: Pick<SpamEvent, "time" | "since" | "side">, bars1m: readonly Candle[], p: FollowParams = DEFAULT_FOLLOW_PARAMS): FollowStep[] {
  const up = e.side === "DOWN"; // against a DOWN bettor = up
  const from = Math.floor(e.since / MIN) * MIN;
  const bars = bars1m.filter((c) => c.openTime >= from && c.openTime + MIN <= e.time + p.periodMs);
  const start = bars[0]?.open;
  if (start === undefined || bars[0]!.openTime !== from) return [];
  const against = (px: number): number => (up ? px - start : start - px);
  const out: FollowStep[] = [];
  const has = (st: FollowStage): boolean => out.some((x) => x.stage === st);
  let extreme = start;
  let failedAt: number | null = null;
  let followed = false;
  for (const c of bars) {
    const t = c.openTime + MIN;
    const live = t > e.time;
    // Already back at the start when the alert fires: nothing left to follow.
    if (live && !followed && against(extreme) / start >= p.minRun && against(c.open) <= 0) return [];
    const far = up ? c.high : c.low;
    if (against(far) > against(extreme)) extreme = far;
    if (!live) continue;
    followed = true;
    const run = against(extreme);
    const step = (stage: FollowStage): void => void out.push({ stage, time: t, price: c.close, start, extreme });
    if (run / start < p.minRun) continue;
    if (against(c.close) <= 0) {
      step("returned");
      return out;
    }
    if (!has("fading") && run - against(c.close) >= run * p.fadeShare) {
      step("fading");
      failedAt = run;
    } else if (failedAt !== null && !has("resumed") && run > failedAt) step("resumed");
  }
  const last = bars[bars.length - 1]!;
  if (last.openTime + MIN >= Math.floor((e.time + p.periodMs) / MIN) * MIN && against(extreme) / start >= p.minRun) {
    out.push({ stage: "ended", time: e.time + p.periodMs, price: last.close, start, extreme });
  }
  return out;
}

const usd = (x: number): string => x.toLocaleString("en-US", { maximumFractionDigits: 0 });

export function formatFollow(asset: string, side: BetSide, s: FollowStep): string {
  const run = Math.abs(s.extreme - s.start);
  const back = run === 0 ? 0 : (Math.abs(s.extreme - s.price) / run) * 100;
  const word = side === "DOWN" ? "high" : "low";
  const levels = `Now ${usd(s.price)} · ${word} ${usd(s.extreme)} · started ${usd(s.start)}`;
  const head: Record<FollowStage, string> = {
    fading: `🔄 ${asset}: the move against the ${side} trader is fading. It has given back ${back.toFixed(0)}% of the run.`,
    resumed: `⚠️ ${asset}: the fade failed. Price has made a new ${word}, so the move against ${side} is still running.`,
    returned: `✅ ${asset}: fully back to where the ${side} trader started.`,
    ended: `⏱️ ${asset}: watch over, no full return. It gave back ${back.toFixed(0)}% of the run.`,
  };
  return `${head[s.stage]}\n${levels}`;
}

export interface FollowStats {
  followed: number;
  faded: number;
  resumedAfterFade: number;
  returned: number;
  returnedAfterFade: number;
  /** Further move against the trader's side after the alert, until return or period end (fractions, ascending). */
  adverse: number[];
  /** Same, measured from the fade message on. */
  adverseAfterFade: number[];
  /** Bet the trader's side at the fade message, by hold. */
  atFade: { hold: number; b: Bucket; halves: Bucket[] }[];
}

/** What happened after past events: how often it faded and returned, and how far it ran first. */
export function followStats(events: readonly SpamEvent[], candles1m: readonly Candle[], start: number, end: number, p: FollowParams = DEFAULT_FOLLOW_PARAMS, holds = [30, 60, 120]): FollowStats {
  const idx = new Map(candles1m.map((c, i) => [c.openTime, i]));
  const closeAt = (t: number): number | undefined => candles1m[idx.get(t - MIN) ?? -1]?.close;
  const st: FollowStats = { followed: 0, faded: 0, resumedAfterFade: 0, returned: 0, returnedAfterFade: 0, adverse: [], adverseAfterFade: [], atFade: [] };
  const fades: { entry: number; side: BetSide }[] = [];
  for (const e of events) {
    const i0 = idx.get(Math.floor(e.since / MIN) * MIN);
    if (i0 === undefined) continue;
    const bars = candles1m.slice(i0, i0 + Math.ceil((e.time + p.periodMs - e.since) / MIN) + 2);
    const steps = followSteps(e, bars, p);
    if (steps.length === 0) continue;
    st.followed++;
    const fade = steps.find((x) => x.stage === "fading");
    const ret = steps.find((x) => x.stage === "returned");
    if (ret) st.returned++;
    if (fade) {
      st.faded++;
      if (ret) st.returnedAfterFade++;
      if (steps.some((x) => x.stage === "resumed")) st.resumedAfterFade++;
      fades.push({ entry: fade.time, side: e.side });
    }
    const stop = ret?.time ?? e.time + p.periodMs;
    const worst = (from: number): number => {
      const px = closeAt(Math.floor(from / MIN) * MIN);
      if (px === undefined) return 0;
      const w = bars.filter((c) => c.openTime >= Math.floor(from / MIN) * MIN && c.openTime < stop).map((c) => (e.side === "DOWN" ? c.high / px - 1 : 1 - c.low / px));
      return Math.max(0, ...w);
    };
    st.adverse.push(worst(e.time));
    if (fade) st.adverseAfterFade.push(worst(fade.time));
  }
  st.adverse.sort((a, b) => a - b);
  st.adverseAfterFade.sort((a, b) => a - b);
  st.atFade = holds.map((hold) => {
    const f = (x: typeof fades): Bucket =>
      bucket(
        x.map((t) => {
          const [a, z] = [closeAt(t.entry), closeAt(t.entry + hold * MIN)];
          return a === undefined || z === undefined ? null : t.side === "UP" ? z > a : z < a;
        })
      );
    return { hold, b: f(fades), halves: slices(fades, start, end, 2).map(f) };
  });
  return st;
}

export function formatFollowStats(label: string, s: FollowStats): string {
  const q = (xs: number[], f: number): string => (xs.length === 0 ? "—" : `${(xs[Math.floor((xs.length - 1) * f)]! * 100).toFixed(2)}%`);
  const of = (a: number, n: number): string => `${a} of ${n}${n > 0 ? ` (${pct(a / n)})` : ""}`;
  const risk = (xs: number[]): string => `median ${q(xs, 0.5)} · 1 in 4 ≥ ${q(xs, 0.75)} · 1 in 10 ≥ ${q(xs, 0.9)} · worst ${q(xs, 1)}`;
  return [
    `── after the alert · ${label} ──`,
    `  followed ${s.followed} (BTC had run ≥ 0.1% against the trader)`,
    `  faded (gave back 1/3 of the run)     ${of(s.faded, s.followed)}`,
    `  returned to the start price          ${of(s.returned, s.followed)}`,
    `  returned, once a fade was called     ${of(s.returnedAfterFade, s.faded)}`,
    `  new extreme after the fade call      ${of(s.resumedAfterFade, s.faded)}`,
    `  further move against you, entering at the alert: ${risk(s.adverse)}`,
    `  further move against you, entering at the fade:  ${risk(s.adverseAfterFade)}`,
    ...s.atFade.map((x) => `  bet the trader's side at the fade, H=${String(x.hold).padStart(3)}m  ${cell(x.b)}  halves ${x.halves.map(cell).join(" | ")}`),
  ].join("\n");
}

export function formatControlRows(label: string, rows: readonly ControlRow[], be: number): string {
  const L = [`── ${label} ──`];
  for (const r of rows) {
    for (const [name, all, h, t] of [
      ["bet UP  ", r.up, r.halvesUp, r.thirdsUp],
      ["bet DOWN", r.down, r.halvesDown, r.thirdsDown],
    ] as const) {
      const pass = [...h, ...t].every((x) => x.n > 0 && x.floor > be);
      L.push(`  ${name} H=${String(r.hold).padStart(3)}m  ${cell(all).padEnd(25)} halves ${h.map(cell).join(" | ")}  thirds ${t.map(cell).join(" | ")}${pass ? "  PASS" : ""}`);
    }
  }
  return L.join("\n");
}
