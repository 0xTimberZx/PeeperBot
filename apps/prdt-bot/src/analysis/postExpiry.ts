// Post-expiry check — "the market keeps rolling my way right after my 30-minute
// trade expires." Research only: nothing here changes an alert or a bet.
//
// For every call (an entry at a 5m close, settled 30m later) it measures, in the
// BET's direction:
//   before  = entry → settle (the bet itself)
//   after   = settle → settle + 15 / 30 / 60 minutes
// and splits that by lost vs won calls. Three yardsticks say whether "after a
// loss it goes my way" is anything more than ordinary market behaviour:
//   - won calls (same measure),
//   - time-matched random windows: every 30m window in the sample whose settle
//     falls on the same hour:minute of the day as the call's settle, and
//   - the unconditional drift (every 30m window, any time).
// The cleanest number is the per-call EXCESS: the call's post-settle move minus
// the mean post-settle move of random windows settling at the same hour:minute.
//
// The practical question is answered too: on the same calls, would a 60m bet
// (entry → settle + 30m) have scored better, PRDT-style (flat = loss)?

import type { Candle } from "../feed/binance.js";
import type { Dir } from "./prdtJournal.js";

const BAR = 5 * 60_000;
const BARS_30 = 6;
const AFTER_BARS = { m15: 3, m30: 6, m60: 12 } as const;

export interface PostCall {
  /** Entry time: close time of the signal 5m bar (ms; any ms within that minute). */
  time: number;
  bet: Dir;
  /** Price at the alert, when known (live calls). Default: the 5m close at `time`. */
  entry?: number;
}

export interface CallPath {
  time: number;
  settleTime: number;
  bet: Dir;
  /** Signed move in the bet's direction, entry → settle (the 30m bet). */
  before: number;
  won: boolean;
  /** Signed moves in the bet's direction from the settle close. */
  after15: number;
  after30: number;
  after60: number;
  /** Entry → settle + 30m: the same call held 60m. */
  hold60: number;
  won60: boolean;
}

/** Index the 5m closes by the minute they close in. */
function closeIndex(candles: readonly Candle[]): Map<number, number> {
  const m = new Map<number, number>();
  candles.forEach((c, i) => m.set(Math.floor(c.closeTime / 60_000), i));
  return m;
}

const sgn = (bet: Dir): number => (bet === "UP" ? 1 : -1);

/** Floor any timestamp to the 5m close at or before it (the close minute). */
export function floorToClose(ts: number): number {
  return Math.floor(ts / BAR) * BAR;
}

/**
 * Follow each call through the 5m series. Calls whose 60m after-settle window
 * runs past the data are dropped (counted in `skipped`).
 */
export function tracePaths(calls: readonly PostCall[], candles: readonly Candle[]): { paths: CallPath[]; skipped: number } {
  const idx = closeIndex(candles);
  const paths: CallPath[] = [];
  let skipped = 0;
  for (const call of calls) {
    // A 5m bar's closeTime is the last ms of the bar; the close "minute" is that minute.
    const i = idx.get(Math.floor((floorToClose(call.time + 1) - 1) / 60_000));
    if (i === undefined || i + BARS_30 + AFTER_BARS.m60 >= candles.length) {
      skipped++;
      continue;
    }
    const s = sgn(call.bet);
    const entry = call.entry ?? candles[i]!.close;
    const settle = candles[i + BARS_30]!.close;
    const at = (k: number): number => candles[i + BARS_30 + k]!.close;
    const before = s * (settle / entry - 1);
    const hold60 = s * (at(BARS_30) / entry - 1);
    paths.push({
      time: call.time,
      settleTime: candles[i + BARS_30]!.closeTime + 1,
      bet: call.bet,
      before,
      won: before > 0,
      after15: s * (at(AFTER_BARS.m15) / settle - 1),
      after30: s * (at(AFTER_BARS.m30) / settle - 1),
      after60: s * (at(AFTER_BARS.m60) / settle - 1),
      hold60,
      won60: hold60 > 0,
    });
  }
  return { paths, skipped };
}

// ─── statistics ──────────────────────────────────────────────────────────────

export interface Rate {
  n: number;
  k: number;
  p: number;
  lo: number;
  hi: number;
}

/** Share with a 95% Wilson interval. */
export function wilson(k: number, n: number, z = 1.96): Rate {
  if (n === 0) return { n, k, p: 0, lo: 0, hi: 0 };
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return { n, k, p, lo: (c - m) / d, hi: (c + m) / d };
}

export interface Mean {
  n: number;
  mean: number;
  /** Half-width of the 95% interval (normal approximation). */
  ci: number;
  sd: number;
}

export function meanCi(xs: readonly number[]): Mean {
  const n = xs.length;
  if (n === 0) return { n, mean: 0, ci: 0, sd: 0 };
  const mean = xs.reduce((a, x) => a + x, 0) / n;
  const sd = n > 1 ? Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1)) : 0;
  return { n, mean, ci: n > 1 ? (1.96 * sd) / Math.sqrt(n) : 0, sd };
}

/** Difference of two means (a − b) with a Welch 95% half-width. */
export function diffCi(a: Mean, b: Mean): { diff: number; ci: number } {
  const se = Math.sqrt((a.n > 1 ? a.sd ** 2 / a.n : 0) + (b.n > 1 ? b.sd ** 2 / b.n : 0));
  return { diff: a.mean - b.mean, ci: 1.96 * se };
}

// ─── time-matched baseline ───────────────────────────────────────────────────

/** Minute of the UTC day (0–1439) a timestamp falls on. */
export const slotOf = (ts: number): number => Math.floor((ts % 86_400_000) / 60_000);

export interface SlotStats {
  n: number;
  /** Mean UP move over the 30m after a settle at this slot. */
  up30: number;
  up15: number;
  up60: number;
  /** Share of those windows that closed up. */
  upShare30: number;
  /** Mean |move| over the 30m after, and over the 30m before (the "bet" window). */
  abs30: number;
  absBefore: number;
}

export interface Baseline {
  bySlot: Map<number, SlotStats>;
  /** Unconditional: every 30m window, any time. */
  drift30: Mean;
  upShare30: Rate;
  abs30: Mean;
}

/**
 * Every 5m close is a possible "settle". For each, the move over the 30m before
 * and the 15/30/60m after. Grouped by minute of day, plus overall.
 */
export function buildBaseline(candles: readonly Candle[]): Baseline {
  const acc = new Map<number, { n: number; u15: number; u30: number; u60: number; ups: number; a30: number; ab: number }>();
  const all30: number[] = [];
  const abs: number[] = [];
  let ups = 0;
  for (let j = BARS_30; j + AFTER_BARS.m60 < candles.length; j++) {
    const c = candles[j]!.close;
    const u30 = candles[j + AFTER_BARS.m30]!.close / c - 1;
    const b = c / candles[j - BARS_30]!.close - 1;
    const slot = slotOf(candles[j]!.closeTime + 1);
    const a = acc.get(slot) ?? { n: 0, u15: 0, u30: 0, u60: 0, ups: 0, a30: 0, ab: 0 };
    a.n++;
    a.u15 += candles[j + AFTER_BARS.m15]!.close / c - 1;
    a.u30 += u30;
    a.u60 += candles[j + AFTER_BARS.m60]!.close / c - 1;
    if (u30 > 0) {
      a.ups++;
      ups++;
    }
    a.a30 += Math.abs(u30);
    a.ab += Math.abs(b);
    acc.set(slot, a);
    all30.push(u30);
    abs.push(Math.abs(u30));
  }
  const bySlot = new Map<number, SlotStats>();
  for (const [slot, a] of acc) {
    bySlot.set(slot, { n: a.n, up15: a.u15 / a.n, up30: a.u30 / a.n, up60: a.u60 / a.n, upShare30: a.ups / a.n, abs30: a.a30 / a.n, absBefore: a.ab / a.n });
  }
  return { bySlot, drift30: meanCi(all30), upShare30: wilson(ups, all30.length), abs30: meanCi(abs) };
}

/** What random windows settling at the call's slot did, in the call's bet direction. */
export function matchedFor(p: CallPath, base: Baseline): { m15: number; m30: number; m60: number; share30: number; abs30: number; absBefore: number } | null {
  const s = base.bySlot.get(slotOf(p.settleTime));
  if (s === undefined) return null;
  const d = sgn(p.bet);
  return {
    m15: d * s.up15,
    m30: d * s.up30,
    m60: d * s.up60,
    share30: d === 1 ? s.upShare30 : 1 - s.upShare30,
    abs30: s.abs30,
    absBefore: s.absBefore,
  };
}

// ─── clock buckets ───────────────────────────────────────────────────────────

export type ClockSplit = "halfHour" | "funding" | "usOpen";

/** Settle exactly on :00 or :30. */
export const onHalfHour = (ts: number): boolean => slotOf(ts) % 30 === 0;
/** Settle at, or in the 30m before, 00:00 / 08:00 / 16:00 UTC (funding; Deribit expiry at 08:00). */
export function nearFunding(ts: number): boolean {
  const m = slotOf(ts);
  return [0, 480, 960, 1440].some((h) => m <= h && m >= h - 30);
}
/** Settle 13:30–14:30 UTC (US data and the cash open). */
export function inUsOpen(ts: number): boolean {
  const m = slotOf(ts);
  return m >= 810 && m <= 870;
}
export const CLOCK_SPLITS: Record<ClockSplit, { label: string; test: (ts: number) => boolean }> = {
  halfHour: { label: "settle on :00/:30", test: onHalfHour },
  funding: { label: "settle at/≤30m before 00/08/16 UTC", test: nearFunding },
  usOpen: { label: "settle 13:30–14:30 UTC", test: inUsOpen },
};

// ─── the report ──────────────────────────────────────────────────────────────

export interface GroupStats {
  n: number;
  before: Mean;
  after15: Mean;
  after30: Mean;
  after60: Mean;
  /** Share whose next 30m went the bet's way (> 0). */
  wentOn30: Rate;
  /** Same, for the time-matched random windows (mean of slot shares). */
  matchedShare30: number;
  matched30: number;
  matched15: number;
  matched60: number;
  /** after30 − matched slot mean, per call. */
  excess30: Mean;
  absBefore: Mean;
  absAfter30: Mean;
  matchedAbs30: number;
  /** |after30| − matched slot mean |after30|, per call. */
  absExcess30: Mean;
}

function groupStats(paths: readonly CallPath[], base: Baseline): GroupStats {
  const m = paths.map((p) => matchedFor(p, base));
  const ok = paths.filter((_, i) => m[i] !== null);
  const mm = m.filter((x): x is NonNullable<typeof x> => x !== null);
  const avg = (xs: number[]): number => (xs.length === 0 ? 0 : xs.reduce((a, x) => a + x, 0) / xs.length);
  return {
    n: paths.length,
    before: meanCi(paths.map((p) => p.before)),
    after15: meanCi(paths.map((p) => p.after15)),
    after30: meanCi(paths.map((p) => p.after30)),
    after60: meanCi(paths.map((p) => p.after60)),
    wentOn30: wilson(paths.filter((p) => p.after30 > 0).length, paths.length),
    matchedShare30: avg(mm.map((x) => x.share30)),
    matched15: avg(mm.map((x) => x.m15)),
    matched30: avg(mm.map((x) => x.m30)),
    matched60: avg(mm.map((x) => x.m60)),
    excess30: meanCi(ok.map((p, i) => p.after30 - mm[i]!.m30)),
    absBefore: meanCi(paths.map((p) => Math.abs(p.before))),
    absAfter30: meanCi(paths.map((p) => Math.abs(p.after30))),
    matchedAbs30: avg(mm.map((x) => x.abs30)),
    absExcess30: meanCi(ok.map((p, i) => Math.abs(p.after30) - mm[i]!.abs30)),
  };
}

export interface ClockRow {
  split: ClockSplit;
  inside: boolean;
  calls: GroupStats;
  lost: GroupStats;
  /** Random windows (all slots in this bucket): mean |30m after|. */
  randomAbs30: number;
  randomN: number;
}

export interface Hold60 {
  n: number;
  win30: Rate;
  win60: Rate;
  /** Lost at 30m but would have won held to 60m — the "if only I'd held". */
  lostThenWon: number;
  /** Won at 30m but would have lost held to 60m. */
  wonThenLost: number;
  /** PRDT EV per 1 staked: p × (payout − 1) − (1 − p). */
  ev30: number;
  ev60: number;
}

export interface PostExpiryReport {
  n: number;
  skipped: number;
  all: GroupStats;
  lost: GroupStats;
  won: GroupStats;
  lostMinusWon30: { diff: number; ci: number };
  baseline: { drift30: Mean; upShare30: Rate; abs30: Mean; windows: number };
  clock: ClockRow[];
  hold60: Hold60;
}

export function analyzePostExpiry(calls: readonly PostCall[], candles: readonly Candle[], payout = 1.9): PostExpiryReport {
  const { paths, skipped } = tracePaths(calls, candles);
  const base = buildBaseline(candles);
  const lostP = paths.filter((p) => !p.won);
  const wonP = paths.filter((p) => p.won);
  const lost = groupStats(lostP, base);
  const won = groupStats(wonP, base);

  const clock: ClockRow[] = [];
  for (const split of Object.keys(CLOCK_SPLITS) as ClockSplit[]) {
    const test = CLOCK_SPLITS[split].test;
    for (const inside of [true, false]) {
      let sum = 0;
      let n = 0;
      for (const [slot, s] of base.bySlot) {
        if (test(slot * 60_000) !== inside) continue;
        sum += s.abs30 * s.n;
        n += s.n;
      }
      const sel = paths.filter((p) => test(p.settleTime) === inside);
      clock.push({
        split,
        inside,
        calls: groupStats(sel, base),
        lost: groupStats(sel.filter((p) => !p.won), base),
        randomAbs30: n === 0 ? 0 : sum / n,
        randomN: n,
      });
    }
  }

  const ev = (p: number): number => p * (payout - 1) - (1 - p);
  const w30 = wilson(wonP.length, paths.length);
  const w60 = wilson(paths.filter((p) => p.won60).length, paths.length);
  return {
    n: paths.length,
    skipped,
    all: groupStats(paths, base),
    lost,
    won,
    lostMinusWon30: diffCi(lost.after30, won.after30),
    baseline: { drift30: base.drift30, upShare30: base.upShare30, abs30: base.abs30, windows: base.drift30.n },
    clock,
    hold60: {
      n: paths.length,
      win30: w30,
      win60: w60,
      lostThenWon: lostP.filter((p) => p.won60).length,
      wonThenLost: wonP.filter((p) => !p.won60).length,
      ev30: ev(w30.p),
      ev60: ev(w60.p),
    },
  };
}

// ─── live calls from the fade-watch job logs ─────────────────────────────────

export interface LiveAlert extends PostCall {
  symbol: string;
  /** When the alert went out (ms). */
  sentAt: number;
}

const LOG_TS = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s?(.*)$/;
const NEW_ALERT = /🔔 ([A-Z0-9]+) — bet (UP|DOWN), (\d+) min @ ([\d,.]+)/;
const OLD_HEAD = /🔔 PeeperBot SIGNAL/;
const OLD_BODY = /^([A-Z0-9]+) · (\d+)m · (UP|DOWN) @ ([\d.]+)/;

/**
 * Pull the fade alerts out of GitHub Actions job logs. Two formats have been
 * used: "🔔 BTC — bet UP, 30 min @ 44,053" and the earlier
 * "🔔 PeeperBot SIGNAL (dry-run)" followed by "BTCUSDT · 30m · UP @ 73173.4".
 * Test pings (price 0 or a TEST line right after) are dropped. Duplicates
 * (same symbol, same 5m close) are merged. Only `holdMin` alerts are kept.
 */
export function parseAlertLog(text: string, holdMin = 30): LiveAlert[] {
  const lines = text.split(/\r?\n/).map((l) => {
    const m = LOG_TS.exec(l);
    return m === null ? { ts: NaN, body: l } : { ts: Date.parse(m[1]!), body: m[2]! };
  });
  const out: LiveAlert[] = [];
  const isTest = (k: number): boolean => lines.slice(k + 1, k + 4).some((l) => /TEST/.test(l.body));
  for (let k = 0; k < lines.length; k++) {
    const { ts, body } = lines[k]!;
    if (!Number.isFinite(ts)) continue;
    let sym: string | null = null;
    let bet: Dir | null = null;
    let min = 0;
    let price = 0;
    let bodyLine = k;
    const a = NEW_ALERT.exec(body);
    if (a !== null) {
      sym = a[1]!.endsWith("USDT") ? a[1]! : `${a[1]!}USDT`;
      bet = a[2] as Dir;
      min = Number(a[3]);
      price = Number(a[4]!.replace(/,/g, ""));
    } else if (OLD_HEAD.test(body)) {
      const b = OLD_BODY.exec(lines[k + 1]?.body ?? "");
      if (b === null) continue;
      sym = b[1]!;
      min = Number(b[2]);
      bet = b[3] as Dir;
      price = Number(b[4]);
      bodyLine = k + 1;
    } else continue;
    if (min !== holdMin || !(price > 0) || isTest(bodyLine)) continue;
    out.push({ symbol: sym, bet, entry: price, sentAt: ts, time: floorToClose(ts) });
  }
  return dedupeAlerts(out);
}

export function dedupeAlerts(alerts: readonly LiveAlert[]): LiveAlert[] {
  const seen = new Map<string, LiveAlert>();
  for (const a of alerts) {
    const key = `${a.symbol}|${a.time}`;
    const prev = seen.get(key);
    if (prev === undefined || a.sentAt < prev.sentAt) seen.set(key, a);
  }
  return [...seen.values()].sort((x, y) => x.time - y.time || x.symbol.localeCompare(y.symbol));
}

// ─── formatting ──────────────────────────────────────────────────────────────

const pc = (x: number, d = 3): string => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(d)}%`;
const ab = (x: number, d = 3): string => `${(x * 100).toFixed(d)}%`;
const mci = (m: Mean, d = 3): string => (m.n === 0 ? "—" : `${pc(m.mean, d)} ±${ab(m.ci, d)}`);
const rate = (r: Rate): string => (r.n === 0 ? "—" : `${(r.p * 100).toFixed(1)}% [${(r.lo * 100).toFixed(1)}–${(r.hi * 100).toFixed(1)}] (${r.k}/${r.n})`);

export function formatPostExpiry(title: string, r: PostExpiryReport, opts: { breakeven: number; period?: string }): string {
  const L: string[] = [];
  L.push(`═══════ Post-expiry · ${title} ═══════`);
  if (opts.period) L.push(opts.period);
  L.push(`${r.n} calls traced${r.skipped > 0 ? ` (${r.skipped} skipped: no 5m data for the full path)` : ""} · moves are in the BET's direction (+ = went your way) · 95% intervals`);
  L.push("");
  L.push("1. The bet (entry → settle) and what came after the settle");
  L.push(`  ${"".padEnd(10)}${"n".padStart(5)}  ${"bet 30m".padEnd(19)}${"next 15m".padEnd(19)}${"next 30m".padEnd(19)}${"next 60m".padEnd(19)}`);
  for (const [label, g] of [["all", r.all], ["lost", r.lost], ["won", r.won]] as const) {
    L.push(`  ${label.padEnd(10)}${String(g.n).padStart(5)}  ${mci(g.before).padEnd(19)}${mci(g.after15).padEnd(19)}${mci(g.after30).padEnd(19)}${mci(g.after60).padEnd(19)}`);
  }
  L.push(`  ${"matched".padEnd(10)}${"".padStart(5)}  ${"".padEnd(19)}${pc(r.all.matched15).padEnd(19)}${pc(r.all.matched30).padEnd(19)}${pc(r.all.matched60).padEnd(19)}  (random windows settling at the same hour:minute, bet direction)`);
  L.push("");
  L.push("2. After the settle: did the next 30m go the bet's way?");
  L.push(`  after a LOST call   ${rate(r.lost.wentOn30)}   mean ${mci(r.lost.after30)}`);
  L.push(`  after a WON call    ${rate(r.won.wentOn30)}   mean ${mci(r.won.after30)}`);
  L.push(`  time-matched random ${(r.lost.matchedShare30 * 100).toFixed(1)}% (slots of lost calls) / ${(r.won.matchedShare30 * 100).toFixed(1)}% (won)   mean ${pc(r.lost.matched30)} / ${pc(r.won.matched30)}`);
  L.push(`  unconditional drift up-share ${rate(r.baseline.upShare30)}   mean up-move ${mci(r.baseline.drift30, 4)}  (${r.baseline.windows} windows)`);
  L.push(`  excess over matched, LOST calls: ${mci(r.lost.excess30)}   WON calls: ${mci(r.won.excess30)}`);
  L.push(`  lost − won, next 30m: ${pc(r.lostMinusWon30.diff)} ±${ab(r.lostMinusWon30.ci)}`);
  L.push("");
  L.push("3. Size: mean |move|");
  for (const [label, g] of [["all", r.all], ["lost", r.lost], ["won", r.won]] as const) {
    L.push(
      `  ${label.padEnd(5)} bet window ${ab(g.absBefore.mean)}   next 30m ${ab(g.absAfter30.mean)}   matched random next 30m ${ab(g.matchedAbs30)}   excess ${mci(g.absExcess30)}`
    );
  }
  L.push(`  all windows, any time: next 30m |move| ${ab(r.baseline.abs30.mean)}`);
  L.push("");
  L.push("4. Clock: is post-settle movement bigger at these times — for the calls AND for random windows?");
  L.push(`  ${"".padEnd(40)}${"calls".padStart(6)}  ${"|next 30m|".padEnd(11)}${"random |30m|".padEnd(13)}${"lost→went on".padEnd(28)}excess (lost)`);
  for (const row of r.clock) {
    const label = `${row.inside ? "" : "not "}${CLOCK_SPLITS[row.split].label}`;
    L.push(
      `  ${label.padEnd(40)}${String(row.calls.n).padStart(6)}  ${ab(row.calls.absAfter30.mean).padEnd(11)}${ab(row.randomAbs30).padEnd(13)}${rate(row.lost.wentOn30).padEnd(28)}${mci(row.lost.excess30)}`
    );
  }
  L.push("");
  const h = r.hold60;
  L.push(`5. Same calls held 60m instead of 30m (PRDT ${(1 / opts.breakeven).toFixed(2)}×, breakeven ${(opts.breakeven * 100).toFixed(1)}%, flat = loss)`);
  L.push(`  30m bet: win ${rate(h.win30)}   EV ${pc(h.ev30, 1)} per stake`);
  L.push(`  60m bet: win ${rate(h.win60)}   EV ${pc(h.ev60, 1)} per stake`);
  L.push(`  lost at 30m but would have won at 60m: ${h.lostThenWon}   won at 30m but would have lost at 60m: ${h.wonThenLost}`);
  L.push("═══════════════════════════════════");
  return L.join("\n");
}
