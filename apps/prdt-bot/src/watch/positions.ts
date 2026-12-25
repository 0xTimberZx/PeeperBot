// Positions you tell the bot about in Telegram, and what it tells you back.
//
//   "10x long", "short 25x eth @ 3400"   a leverage position
//   "btc down 30m", "up 1h", "put 2h"    a timed (option / up-down) play
//   "closed", "closed eth"               you're out
//   "positions"                          what's open
//   "gauge"                              how past survival gauges held up
//   "commands" or /help                  this list, with examples
//   "silent" / "loud"                    mute / unmute gauges and cover-bet ideas
//   "liq 47120" / "liq rough"            your exchange's exact liquidation price, used by everything
//   "target 48900" / "target off"        aim a leverage position: target-vs-liquidation odds, ping when it trades
//   "record"                             timed plays split by leverage open / not, real / paper
//   "paper btc up 30m"                   a timed play you didn't place (placebo)
//
// A leverage position at 25x+ also gets a survival gauge every 4 hours: the
// rough chance its liquidation level isn't reached before the next major
// session open + 1h. Each reading is logged privately (position-gauges.jsonl,
// never uploaded) so the gauge's calibration can be checked before it is ever
// used as a confidence filter.
//
// It only watches: it never places, changes or closes anything. A leverage
// position gets one warning halfway to its rough liquidation level, one at
// 80%, and one if that level trades. A timed play gets its result at expiry.
//
// The rough level is entry ± 1/leverage. Fees and maintenance margin put the
// real one closer, so the messages say so. Nothing here is written to the
// console: the job logs are public.

import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Candle } from "../feed/binance.js";
import { classifyReply } from "./fadeReplies.js";
import { SESSION_NAME, calibration, normCdf, perMinuteVol, survivalGauge, touched, type GaugeRecord } from "../analysis/survival.js";

const MIN = 60_000;
/** A leverage position with no word from you for this long stops being watched. */
export const MAX_WATCH_MS = 48 * 60 * MIN;

export type PosSide = "LONG" | "SHORT";

export type PositionMessage =
  | { kind: "open"; asset: string; side: PosSide; leverage: number | null; minutes: number | null; entry: number | null }
  | { kind: "close"; asset: string | null }
  | { kind: "leverage"; asset: string | null; leverage: number }
  | { kind: "list" }
  | { kind: "unclear"; ask: string };

const SIDES: Record<string, PosSide> = {
  long: "LONG", longed: "LONG", longing: "LONG", up: "LONG", call: "LONG", calls: "LONG", buy: "LONG", bought: "LONG",
  short: "SHORT", shorted: "SHORT", shorting: "SHORT", down: "SHORT", put: "SHORT", puts: "SHORT", sell: "SHORT", sold: "SHORT",
};
const ASSETS: Record<string, string> = { btc: "BTC", bitcoin: "BTC", eth: "ETH", ether: "ETH", ethereum: "ETH" };

/** Read one message. null = not about a position. */
export function parsePosition(message: string): PositionMessage | null {
  // Stops and targets are yours to manage; drop them so "sl 96000" isn't read as an entry or a loss.
  const raw = message.replace(/\b(sl|tp|stop|stop loss|target|take profit)\b\s*(at|@|:)?\s*\$?\d[\d,.]*k?/gi, " ");
  const text = raw.toLowerCase().replace(/(\d),(?=\d{3}\b)/g, "$1").replace(/[’']/g, "");
  const words = text.split(/[^a-z0-9.@]+/).filter((w) => w.length > 0);
  if (/^\/?positions?\??$/.test(text.trim())) return { kind: "list" };
  const assets = new Set(words.map((w) => ASSETS[w]).filter((a): a is string => a !== undefined));
  const asset = assets.size === 1 ? [...assets][0]! : null;
  // Short and starting with the word, so "closed my laptop, back later" isn't read as an exit.
  if (/^(im |i )?(close|closed|exit|exited|closing)\b/.test(text.trim()) && words.filter((w) => !(w in ASSETS)).length <= 4) return { kind: "close", asset };

  // "reduced btc leverage to 40x", "decreased to 40", "lowered lev 25x": a change to an open position.
  if (/\b(reduc\w*|decreas\w*|lower\w*|cut|dropped|increas\w*|rais\w*|changed|adjusted|set)\b/.test(text) && (/\b(lev|leverage)\b/.test(text) || /\bto\s*\d/.test(text))) {
    const n = /(\d+(?:\.\d+)?)\s?x?(?![\d.])/.exec(text.replace(/@\s*\$?\d[\d.]*k?/g, " "));
    if (n !== null) {
      const leverage = Number(n[1]);
      if (!(leverage >= 1 && leverage <= 1000)) return { kind: "unclear", ask: `${leverage}x doesn't look right. Send e.g. "reduced btc leverage to 40x".` };
      return { kind: "leverage", asset, leverage };
    }
  }

  const lev = /(?:^|[^\w.])(\d+(?:\.\d+)?)\s?x(?![a-z0-9])|(?:^|\s)x(\d+(?:\.\d+)?)\b/.exec(text);
  const time = /(?:^|[^\w.])(\d+(?:\.\d+)?)\s?(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)(?![a-z0-9])/.exec(text);
  const sides = new Set(words.map((w) => SIDES[w]).filter((x): x is PosSide => x !== undefined));
  if (sides.size === 0 || (lev === null && time === null)) return null;
  // "won the 10x long" is a result, not a new position.
  if (classifyReply(raw) !== null) return null;
  if (sides.size > 1) return { kind: "unclear", ask: "Which way? I read both directions in that. Send e.g. \"10x short\" or \"down 30m\"." };
  if (assets.size > 1) return { kind: "unclear", ask: "One coin per message please, e.g. \"btc 10x short\"." };
  const leverage = lev === null ? null : Number(lev[1] ?? lev[2]);
  if (leverage !== null && !(leverage >= 1 && leverage <= 1000)) return { kind: "unclear", ask: `${leverage}x doesn't look right. Send e.g. "10x short".` };
  const minutes = time === null ? null : Math.round(Number(time[1]) * (time[2]!.startsWith("h") ? 60 : 1));
  if (minutes !== null && !(minutes >= 1 && minutes <= 7 * 1440)) return { kind: "unclear", ask: "I can follow 1 minute to 7 days. Send e.g. \"down 30m\"." };
  const at = /(?:@|\bat|\bfrom|\bentry)\s*\$?(\d+(?:\.\d+)?)(k?)(?![\w.])/.exec(text);
  const entry = at === null ? null : Number(at[1]) * (at[2] === "k" ? 1000 : 1);
  return { kind: "open", asset: asset ?? "BTC", side: [...sides][0]!, leverage, minutes, entry };
}

export interface Position {
  asset: string;
  side: PosSide;
  leverage: number | null;
  entry: number;
  /** Your exchange's exact liquidation price ("liq 47120"); replaces the rough one everywhere. */
  liq?: number;
  openedAt: number;
  /** Timed play: when it ends. */
  endsAt: number | null;
  /** Bars before this were already checked (ms). */
  checkedTo: number;
  told: ("fifth" | "half" | "near")[];
  /** Your message, to answer under it. */
  messageId: number;
  /** When the last survival gauge was sent (ms). */
  lastGaugeAt?: number;
  /** A price you're aiming for with a leverage position ("target 48900"); told once when it trades. */
  target?: number;
  targetTold?: boolean;
  /** Last close seen while a target is set, to catch a jump across it between checks. */
  lastPx?: number;
  /** Timed play: was a leverage position open when it was logged? */
  levOpen?: boolean;
  /** Timed play logged but not placed (a placebo for "does my bet move price?"). */
  paper?: boolean;
  /** Timed play path, bet-signed: minutes closed ahead, minutes seen, best and worst gain. */
  ahead?: number;
  mins?: number;
  best?: number;
  worst?: number;
}

/**
 * Holding a leverage position toward a target: the chance price reaches the target before the rough
 * liquidation level, and the chance of touching each within `hours`. Driftless random walk with recent
 * 1m volatility: the no-edge baseline. Whether a liquidation cluster pulls price there is untested.
 */
export function targetOdds(o: { side: PosSide; price: number; liq: number; target: number; sigmaPerMin: number; hours?: number }): {
  profitSide: boolean;
  targetFirst: number | null;
  touchTarget: number;
  touchLiq: number;
} {
  const dT = Math.abs(Math.log(o.target / o.price));
  const dL = Math.abs(Math.log(o.liq / o.price));
  const s = o.sigmaPerMin * Math.sqrt((o.hours ?? 8) * 60);
  const touch = (d: number): number => (s > 0 ? Math.max(0, Math.min(1, 2 * (1 - normCdf(d / s)))) : 0);
  const profitSide = o.side === "LONG" ? o.target > o.price : o.target < o.price;
  return { profitSide, targetFirst: profitSide && dT + dL > 0 ? dL / (dL + dT) : null, touchTarget: touch(dT), touchLiq: touch(dL) };
}

/** How a timed play won or lost, from its path. */
export type PathGrade = "smooth win" | "bumpy win" | "gave it back" | "loss" | "never ahead";
export const PATH_GRADES: readonly PathGrade[] = ["smooth win", "bumpy win", "gave it back", "loss", "never ahead"];

/** Smooth = won and closed ahead in ≥ 75% of its minutes; gave it back = lost after being ahead ≥ 50% of them. */
export function pathGrade(won: boolean, ahead: number, mins: number): PathGrade {
  const share = mins > 0 ? ahead / mins : 0;
  if (won) return share >= 0.75 ? "smooth win" : "bumpy win";
  if (ahead === 0) return "never ahead";
  return share >= 0.5 ? "gave it back" : "loss";
}

export interface TimedResult {
  ts: number;
  asset: string;
  side: PosSide;
  minutes: number;
  levOpen: boolean;
  paper: boolean;
  won: boolean;
  grade: PathGrade;
  ahead: number;
  mins: number;
  best: number;
  worst: number;
  final: number;
}

/** Your timed plays by whether a leverage position was open, and real vs paper. */
export function formatTimedRecord(rows: readonly TimedResult[]): string {
  if (rows.length === 0) return 'No timed plays scored yet. Log them like "btc up 30m" (or "paper btc up 30m" for one you don\'t place).';
  const pct = (a: number, b: number): string => (b === 0 ? "—" : `${Math.round((100 * a) / b)}%`);
  const line = (label: string, g: readonly TimedResult[]): string => {
    if (g.length === 0) return `${label}: none yet`;
    const won = g.filter((r) => r.won).length;
    const by = PATH_GRADES.map((k) => `${k} ${g.filter((r) => r.grade === k).length}`).join(" · ");
    const ahead = g.reduce((a, r) => a + r.ahead, 0) / Math.max(1, g.reduce((a, r) => a + r.mins, 0));
    return `${label}: ${won} of ${g.length} won (${pct(won, g.length)}) · ahead ${Math.round(ahead * 100)}% of minutes\n    ${by}`;
  };
  const real = rows.filter((r) => !r.paper);
  const paper = rows.filter((r) => r.paper);
  const out = [
    `📒 Your timed plays · ${rows.length} scored (by OKX price)`,
    line("  Leverage open    ", real.filter((r) => r.levOpen)),
    line("  No leverage open ", real.filter((r) => !r.levOpen)),
  ];
  if (paper.length > 0) out.push(line("  Paper (not placed)", paper));
  out.push(
    "By length (real plays):",
    line("  30 min or less   ", real.filter((r) => r.minutes <= 30)),
    line("  31 min to 2h     ", real.filter((r) => r.minutes > 30 && r.minutes < 120)),
    line("  2h or more       ", real.filter((r) => r.minutes >= 120))
  );
  const a = real.filter((r) => r.levOpen).length;
  const b = real.filter((r) => !r.levOpen).length;
  const short = real.filter((r) => r.minutes <= 30).length;
  const long = real.filter((r) => r.minutes >= 120).length;
  out.push(
    a < 20 || b < 20
      ? `Leverage open vs not: too few to compare yet (about 20 each needed; have ${a} and ${b}). Groups this small can differ by 20+ points from luck alone.`
      : "Leverage open vs not: compare the win rates and the smooth-win share; a real difference shows up in both."
  );
  out.push(
    short < 20 || long < 20
      ? `30 min vs 2h+: too few to compare yet (have ${short} and ${long}).`
      : "30 min vs 2h+: compare the win rates; the fade backtest found 60m worse than 30m, so longer isn't automatically safer."
  );
  return out.join("\n");
}

/** Leverage at or above this gets a survival gauge every GAUGE_EVERY_MS. */
export const GAUGE_MIN_LEVERAGE = 25;
export const GAUGE_EVERY_MS = 4 * 3_600_000;

/** Where your scored timed plays are kept (private, never uploaded). */
export function resultsPath(positionsPath: string): string {
  return /positions\.json$/.test(positionsPath) ? positionsPath.replace(/positions\.json$/, "position-results.jsonl") : `${positionsPath}.results.jsonl`;
}

/** Where silent mode is kept: next to the positions file (never uploaded either). */
export function modePath(positionsPath: string): string {
  return /positions\.json$/.test(positionsPath) ? positionsPath.replace(/positions\.json$/, "positions-mode.json") : `${positionsPath}.mode.json`;
}

/** Older 5m bars ending at endTime, for checking how past gauges turned out. */
export type HistFetch = (symbol: string, endTime: number, limit: number) => Promise<Candle[]>;

const usd = (x: number): string => x.toLocaleString("en-US", { maximumFractionDigits: x >= 1000 ? 0 : 2 });
const signed = (x: number, dp = 2): string => `${x >= 0 ? "+" : "−"}${Math.abs(x * 100).toFixed(dp)}%`;
const hhmm = (t: number): string => new Date(t).toISOString().slice(11, 16);

/** Liquidation level: your exchange's exact one if you sent it ("liq 47120"), else rough (whole margin gone, before fees and maintenance margin). */
export const roughLiq = (p: Pick<Position, "side" | "entry" | "leverage"> & { liq?: number }): number | null =>
  p.leverage === null ? null : p.liq !== undefined ? p.liq : p.leverage <= 1 ? null : p.side === "LONG" ? p.entry * (1 - 1 / p.leverage) : p.entry * (1 + 1 / p.leverage);
/** "rough liquidation" or "liquidation (exchange)", for messages. */
const liqName = (p: { liq?: number }): string => (p.liq !== undefined ? "liquidation (your exchange's)" : "rough liquidation");

export const describe = (p: Position): string =>
  p.leverage !== null ? `${p.asset} ${p.side} ${p.leverage}x from ${usd(p.entry)}` : `${p.asset} ${p.side === "LONG" ? "UP" : "DOWN"} from ${usd(p.entry)}`;

/** Move in your favour since entry (fraction of price). */
const gain = (p: Position, px: number): number => (p.side === "LONG" ? px / p.entry - 1 : 1 - px / p.entry);

/** One look at a position with the 1m bars since it was last checked. */
/** At this leverage and above, warnings start at 20% of the way and can suggest a cover bet. */
export const COVER_MIN_LEVERAGE = 80;

/** A warning re-arms once price is this far (fraction of the way to liquidation) back below its level. */
export const REARM_BACKOFF = 0.1;

/**
 * The cover idea for a high-leverage position heading toward liquidation: a
 * longer timed bet the other way, which pays if the move keeps going. Plainly
 * labelled untested; the bet wins on any finish past the current price, not
 * only at the liquidation level.
 */
export function coverHint(p: Position, price: number, liq: number): string {
  const bet = p.side === "LONG" ? "DOWN" : "UP";
  return (
    `💡 No timed bet open. If you want cover: a ${bet} bet of 1–4h from ${usd(price)} pays if ${p.asset} keeps heading toward your liquidation (${usd(liq)}). ` +
    `It wins on any finish ${bet === "DOWN" ? "below" : "above"} ${usd(price)}, not only at liquidation. Untested idea, and a coin flip on its own: size it small.`
  );
}

export function checkPosition(
  p: Position,
  bars: readonly Candle[],
  now: number,
  opts: { suggestCover?: boolean } = {}
): { messages: string[]; done: boolean; next: Position; result?: TimedResult } {
  const next: Position = { ...p, told: [...p.told] };
  let result: TimedResult | undefined;
  const messages: string[] = [];
  const limit = p.endsAt === null ? now : Math.min(now, p.endsAt);
  const fresh = bars.filter((c) => c.openTime >= p.checkedTo && c.openTime + MIN <= limit).sort((a, b) => a.openTime - b.openTime);
  const liq = roughLiq(p);
  const last = fresh[fresh.length - 1];
  if (last !== undefined) next.checkedTo = last.openTime + MIN;
  if (liq !== null && fresh.length > 0) {
    const worst = p.side === "LONG" ? Math.min(...fresh.map((c) => c.low)) : Math.max(...fresh.map((c) => c.high));
    const used = (worst - p.entry) / (liq - p.entry);
    if (used >= 1) {
      return { messages: [`🛑 ${describe(p)}: price traded through the ${liqName(p)} level (${usd(liq)}). Check the position on your exchange. I've stopped following it.`], done: true, next };
    }
    // Backed off a level by 10 points since the last check (e.g. closed under 40% after the 50%
    // warning): that warning, and any above it, can fire again if price heads back toward liquidation.
    // Checked before this pass's warning, so a wick and its own bar's close can't re-arm each other.
    const usedNow = (last!.close - p.entry) / (liq - p.entry);
    const level = { fifth: 0.2, half: 0.5, near: 0.8 } as const;
    const kept = next.told.filter((t) => usedNow > level[t] - REARM_BACKOFF);
    if (kept.length !== next.told.length) next.told = kept;
    const high = p.leverage !== null && p.leverage >= COVER_MIN_LEVERAGE;
    const stage = used >= 0.8 ? "near" : used >= 0.5 ? "half" : high && used >= 0.2 ? "fifth" : null;
    const rank = { fifth: 1, half: 2, near: 3 } as const;
    const highest = Math.max(0, ...next.told.map((t) => rank[t]));
    if (stage !== null && rank[stage] > highest) {
      next.told.push(stage);
      messages.push(
        `⚠️ ${describe(p)}: price reached ${usd(worst)}, ${(used * 100).toFixed(0)}% of the way to ${liqName(p)} (${usd(liq)}).${p.liq !== undefined ? "" : ' The real level is closer because of fees and margin: send "liq 47120" with your exchange\'s number.'}` +
          (high && opts.suggestCover === true ? `\n${coverHint(p, last!.close, liq)}` : "")
      );
    }
  }
  if (p.target !== undefined && p.targetTold !== true && fresh.length > 0) {
    const t = p.target;
    // Traded = a bar's range covers it, or price jumped across it between two bars.
    const prev = (i: number): number | undefined => (i > 0 ? fresh[i - 1]!.close : p.lastPx);
    const hit = fresh.some((c, i) => (c.low <= t && c.high >= t) || (prev(i) !== undefined && (prev(i)! - t) * (c.close - t) < 0));
    next.lastPx = fresh[fresh.length - 1]!.close;
    if (hit) {
      next.targetTold = true;
      const g = gain(p, p.target);
      messages.push(
        `🎯 ${describe(p)}: your target ${usd(p.target)} traded (${signed(g)} from entry${p.leverage === null ? "" : `, about ${signed(g * p.leverage, 1)} on margin before fees`}).\n` +
          `If the plan was to let go here, this is the moment. A reversal after a run into a liquidation area is untested, so size any flip small.`
      );
    }
  }
  if (p.endsAt !== null && p.leverage === null) {
    for (const c of fresh) {
      const g = gain(p, c.close);
      next.mins = (next.mins ?? 0) + 1;
      if (g > 0) next.ahead = (next.ahead ?? 0) + 1;
      next.best = Math.max(next.best ?? g, g);
      next.worst = Math.min(next.worst ?? g, g);
    }
  }
  if (p.endsAt !== null && now >= p.endsAt) {
    // Price at the end: the open of the minute nearest to it.
    const at = Math.round(p.endsAt / MIN) * MIN;
    const end = bars.find((c) => c.openTime === at);
    const px = end?.open;
    if (px === undefined) {
      if (now - p.endsAt < 30 * MIN) return { messages, done: false, next };
      messages.push(`⏱️ ${describe(p)}: time's up, but I couldn't get the closing price. Check it on your platform.`);
    } else if (p.leverage !== null) {
      messages.push(`⏱️ ${describe(p)}: time's up. ${p.asset} is ${usd(px)}, about ${signed(gain(p, px) * p.leverage, 1)} on margin before fees.`);
    } else {
      const g = gain(p, px);
      const won = g > 0;
      const ahead = next.ahead ?? 0;
      const mins = next.mins ?? 0;
      const grade = pathGrade(won, ahead, mins);
      result = {
        ts: p.openedAt, asset: p.asset, side: p.side, minutes: Math.round((p.endsAt - p.openedAt) / MIN), levOpen: p.levOpen === true, paper: p.paper === true,
        won, grade, ahead, mins, best: next.best ?? g, worst: next.worst ?? g, final: g,
      };
      messages.push(
        `${won ? "✅" : "❌"} ${p.paper === true ? "Paper · " : ""}${describe(p)}: ended ${won ? "in your favour" : g === 0 ? "flat" : "against you"} at ${usd(px)} (${signed(g)}). By OKX price, so your platform's strike may differ slightly.\n` +
          `${grade[0]!.toUpperCase()}${grade.slice(1)}: ahead ${ahead} of ${mins} min, best ${signed(next.best ?? g)}, worst ${signed(next.worst ?? g)} · leverage ${p.levOpen === true ? "open" : "not open"}.`
      );
    }
    return { messages, done: true, next, result };
  }
  if (p.endsAt === null && now - p.openedAt >= MAX_WATCH_MS) {
    messages.push(`💤 ${describe(p)}: I've followed this for 48 hours and am stopping. Send it again if it's still open.`);
    return { messages, done: true, next };
  }
  return { messages, done: false, next };
}

export type BarFetch = (symbol: string, limit: number) => Promise<Candle[]>;

/** What you can send the bot about your own trades ("commands" or /help in the owner chat). */
export const OWNER_COMMANDS = [
  "📋 Commands (owner chat)",
  "",
  "Log a position (I only watch, never trade):",
  "  btc 40x short @ 47350   leverage position; leave out @ to use the current price",
  "  eth up 30m · btc down 1h · put 2h   a timed bet, scored at expiry",
  "Change or close:",
  "  reduced btc leverage to 40x   moves the rough liquidation level and re-arms the warnings",
  "  closed · closed btc   you're out (closes every open position in that coin)",
  "Look:",
  "  positions   what's open",
  "  gauge   how past survival gauges held up",
  "  liq 47120   your exchange's exact liquidation price for the open leverage position (\"liq rough\" undoes)",
  "  target 48900   aim a leverage position at a price: odds of reaching it before liquidation, and a message when it trades (\"target off\" clears)",
  "  record   your timed plays: with vs without a leverage position open, and how they won (smooth, bumpy, gave it back, never ahead)",
  "  paper btc up 30m   log a bet you DON'T place: scored the same, kept apart in your record",
  "  /streak   the live fade record",
  "Quiet:",
  "  silent   mute the extras (survival gauges, cover-bet ideas); warnings and alerts still come",
  "  loud   turn the extras back on",
  "",
  "Tip: to log without chatter, send it once with the entry (\"btc 40x short @ 47350\"), then stay silent: you'll only hear at 20% (80x+), halfway, 80% and at the level. Add to a position by sending \"closed btc\", then the merged position as your exchange shows it.",
].join("\n");

/** Open positions, kept in one small file between jobs. */
export class PositionBook {
  private open: Position[] = [];
  /** Silent mode: no survival gauges or cover-bet ideas (gauges are still logged privately). */
  private silent = false;

  constructor(
    private readonly path: string | null,
    private readonly bars: BarFetch,
    /** Private log of survival gauges, for checking their calibration later. Null = not logged. */
    private readonly gaugePath: string | null = null,
    private readonly hist: HistFetch | null = null
  ) {
    try {
      if (path !== null) this.open = JSON.parse(readFileSync(path, "utf8")) as Position[];
    } catch {
      // none yet
    }
    try {
      if (path !== null) this.silent = (JSON.parse(readFileSync(modePath(path), "utf8")) as { silent?: boolean }).silent === true;
    } catch {
      // loud by default
    }
  }

  /** "liq 47120": your exchange's exact liquidation price for the open leverage position. */
  private async setLiq(asset: string | null, liq: number): Promise<string> {
    const mine = this.open.filter((p) => p.leverage !== null && p.endsAt === null && (asset === null || p.asset === asset));
    if (mine.length === 0) return `No open leverage position${asset === null ? "" : ` in ${asset}`} logged. Log it first, e.g. "btc 40x long @ 48300", then "liq 47120".`;
    if (mine.length > 1) return 'More than one open leverage position: name the coin, e.g. "liq btc 47120".';
    const p = mine[0]!;
    const wrongSide = p.side === "LONG" ? liq >= p.entry : liq <= p.entry;
    if (wrongSide) return `A ${p.side} from ${usd(p.entry)} liquidates ${p.side === "LONG" ? "below" : "above"} the entry. ${usd(liq)} is on the wrong side: check the number.`;
    if (Math.abs(liq / p.entry - 1) > 0.9) return `${usd(liq)} is too far from the entry (${usd(p.entry)}) to be right: check the number.`;
    const rough = roughLiq({ ...p, liq: undefined });
    const px = await this.price(p.asset);
    // Re-arm the warnings against the new level, keeping only those already past on it.
    let told = p.told;
    if (px !== null) {
      const used = (px - p.entry) / (liq - p.entry);
      told = told.filter((t) => used >= ({ fifth: 0.2, half: 0.5, near: 0.8 } as Record<string, number>)[t]!);
    }
    this.open = this.open.map((x) => (x === p ? { ...x, liq, told } : x));
    this.save();
    const away = px === null ? "" : ` ${p.asset} is ${usd(px)}, ${(Math.abs(liq / px - 1) * 100).toFixed(2)}% away.`;
    const diff = rough === null ? "" : ` The rough estimate was ${usd(rough)}, so the real one is ${usd(Math.abs(liq - rough))} ${Math.abs(liq - p.entry) < Math.abs(rough - p.entry) ? "closer" : "further"}.`;
    return `📍 Liquidation for ${describe(p)} set to ${usd(liq)} (your exchange's number).${diff}${away}\nWarnings, survival gauges and targets now use it. "liq rough" goes back to the estimate; changing leverage clears it.`;
  }

  /** "target 48900": set a target on the open leverage position and say how holding toward it looks. */
  private async setTarget(asset: string | null, target: number): Promise<string> {
    const mine = this.open.filter((p) => p.leverage !== null && p.endsAt === null && (asset === null || p.asset === asset));
    if (mine.length === 0) return `No open leverage position${asset === null ? "" : ` in ${asset}`} logged. Log it first, e.g. "btc 40x long @ 48300", then "target 48900".`;
    if (mine.length > 1) return 'More than one open leverage position: name the coin, e.g. "target btc 48900".';
    const p = mine[0]!;
    const liq = roughLiq(p)!;
    let recent: Candle[];
    try {
      recent = await this.bars(`${p.asset}USDT`, 1000);
    } catch {
      return `I couldn't get the ${p.asset} price just now. Try again in a minute.`;
    }
    const price = [...recent].sort((a, b) => a.openTime - b.openTime)[recent.length - 1]?.close;
    const sigma = perMinuteVol(recent);
    if (price === undefined || sigma === null) return `Not enough recent ${p.asset} prices to work it out. Try again in a minute.`;
    if (Math.abs(target / price - 1) > 0.25) return `Target ${usd(target)} is far from the ${p.asset} price (${usd(price)}). Send it again with the right one.`;
    const o = targetOdds({ side: p.side, price, liq, target, sigmaPerMin: sigma });
    this.open = this.open.map((x) => (x === p ? { ...x, target, targetTold: false } : x));
    this.save();
    const pc = (x: number): string => `${Math.round(x * 100)}%`;
    const head = `🎯 Target ${usd(target)} for ${describe(p)} · ${p.asset} ${usd(price)}, ${liqName(p)} ${usd(liq)}`;
    if (!o.profitSide) {
      return [
        head,
        `That's on the losing side of your position: reaching it moves you toward liquidation, not away.`,
        `Chance of touching it in the next 8h ~${pc(o.touchTarget)}; your liquidation level ~${pc(o.touchLiq)}.`,
        `I'll tell you if it trades. "target off" to clear.`,
      ].join("\n");
    }
    const verdict = o.targetFirst! >= 0.5 ? "Holding: the target is more likely to come first." : "Holding: liquidation is more likely to come first. Less leverage moves it further away.";
    return [
      head,
      `If you hold until one of them trades: target first ~${pc(o.targetFirst!)}, liquidation first ~${pc(1 - o.targetFirst!)}.`,
      `In the next 8h: touch the target ~${pc(o.touchTarget)} · touch liquidation ~${pc(o.touchLiq)}.`,
      verdict,
      `At the target: ${signed(gain(p, target))} from entry, about ${signed(gain(p, target) * p.leverage!, 1)} on margin before fees.`,
      `Rough: recent volatility, no drift, no fees or funding. That's the no-edge baseline; whether a liquidation cluster pulls price there is untested. I'll message you when the target trades. "target off" to clear.`,
    ].join("\n");
  }

  private logResult(r: TimedResult): void {
    if (this.path === null) return;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      appendFileSync(resultsPath(this.path), JSON.stringify(r) + "\n");
    } catch {
      // the result was still sent
    }
  }

  /** Your scored timed plays, oldest first. */
  timedResults(): TimedResult[] {
    if (this.path === null) return [];
    try {
      return readFileSync(resultsPath(this.path), "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as TimedResult);
    } catch {
      return [];
    }
  }

  get isSilent(): boolean {
    return this.silent;
  }

  private setSilent(on: boolean): void {
    this.silent = on;
    if (this.path === null) return;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      writeFileSync(modePath(this.path), JSON.stringify({ silent: on }));
    } catch {
      // kept for this job only
    }
  }

  get count(): number {
    return this.open.length;
  }

  private save(): void {
    if (this.path === null) return;
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, JSON.stringify(this.open));
  }

  private async price(asset: string): Promise<number | null> {
    try {
      const b = await this.bars(`${asset}USDT`, 3);
      return b[b.length - 1]?.close ?? null;
    } catch {
      return null;
    }
  }

  /** Handle one owner message. Returns the answer, or null when it isn't about a position. */
  async handle(text: string, messageId: number, sentAt: number): Promise<string | null> {
    const t = text.trim().toLowerCase().replace(/[.!]+$/, "");
    if (/^\/?(commands|command|help|menu)\??$/.test(t)) return OWNER_COMMANDS;
    if (/^\/?(silent|silence|quiet|mute)( mode)?( on)?$/.test(t)) {
      this.setSilent(true);
      return "🔕 Silent: no survival gauges or cover-bet ideas. You'll still get the 20/50/80% warnings, the liquidation-level message, timed-bet results and fade alerts. Send \"loud\" to undo.";
    }
    if (/^\/?(loud|unmute|unsilent|silent off|quiet off)( mode)?$/.test(t)) {
      this.setSilent(false);
      return "🔔 Loud: survival gauges every 4h (25x+) and cover-bet ideas (80x+) are back on.";
    }
    if (/^\/?(gauge|gauges|survival)\??$/i.test(text.trim())) return this.gaugeReport(sentAt);
    if (/^\/?(record|my record|results|my results|scoreboard)$/.test(t)) return formatTimedRecord(this.timedResults());
    const lq = /^\/?(?:liq|liquidation|liq price)\s+(?:(btc|eth|sol|bnb|xrp|doge)\s+)?(?:at\s+|@\s*)?\$?(\d[\d,]*(?:\.\d+)?)(k?)$/.exec(t);
    if (lq !== null) return this.setLiq(lq[1]?.toUpperCase() ?? null, Number(lq[2]!.replace(/,/g, "")) * (lq[3] === "k" ? 1000 : 1));
    if (/^\/?(?:liq|liquidation)\s+(?:off|clear|rough|reset)$/.test(t)) {
      const had = this.open.some((p) => p.liq !== undefined);
      this.open = this.open.map((p) => ({ ...p, liq: undefined }));
      this.save();
      return had ? "Back to the rough liquidation level." : "No exchange liquidation level was set.";
    }
    const tg = /^\/?(?:target|reach|picker)\s+(?:(btc|eth|sol|bnb|xrp|doge)\s+)?\$?(\d[\d,]*(?:\.\d+)?)(k?)$/.exec(t);
    if (tg !== null) return this.setTarget(tg[1]?.toUpperCase() ?? null, Number(tg[2]!.replace(/,/g, "")) * (tg[3] === "k" ? 1000 : 1));
    if (/^\/?(?:target|reach|picker)\s+(?:off|clear|none)$/.test(t)) {
      const had = this.open.filter((p) => p.target !== undefined);
      this.open = this.open.map((p) => ({ ...p, target: undefined, targetTold: undefined }));
      this.save();
      return had.length === 0 ? "No target set." : "🎯 Target cleared.";
    }
    const paper = /\bpaper\b/i.test(text);
    const m = parsePosition(paper ? text.replace(/\bpaper\b/gi, " ") : text);
    if (m === null) return null;
    if (m.kind === "unclear") return m.ask;
    if (m.kind === "list") return this.open.length === 0 ? "No open positions logged." : `Open:\n${this.open.map((p) => `• ${describe(p)}${p.endsAt === null ? "" : `, ends ${hhmm(p.endsAt)} UTC`}`).join("\n")}`;
    if (m.kind === "close") {
      const mine = this.open.filter((p) => m.asset === null || p.asset === m.asset);
      // Nothing open: leave the message for the won / lost reader.
      if (mine.length === 0) return this.open.length === 0 ? null : `No open ${m.asset} position logged.`;
      if (mine.length > 1 && m.asset === null && new Set(mine.map((p) => p.asset)).size > 1) return `Which one? Send "closed btc" or "closed eth".`;
      const px = await this.price(mine[0]!.asset);
      this.open = this.open.filter((p) => !mine.includes(p));
      this.save();
      return mine
        .map((p) => {
          if (px === null) return `👍 Closed: ${describe(p)}.`;
          const g = gain(p, px);
          return `👍 Closed: ${describe(p)}. ${p.asset} is ${usd(px)}, ${signed(g)} your way${p.leverage === null ? "" : `, about ${signed(g * p.leverage, 1)} on margin before fees`}.`;
        })
        .join("\n");
    }
    if (m.kind === "leverage") {
      const mine = this.open.filter((p) => p.leverage !== null && (m.asset === null || p.asset === m.asset));
      if (mine.length === 0) return `No open leverage position${m.asset === null ? "" : ` in ${m.asset}`} logged. Log it first, e.g. "btc ${m.leverage}x short @ 47350".`;
      if (mine.length > 1) return `More than one open leverage position${m.asset === null ? "" : ` in ${m.asset}`}. Send "closed" for the old one first, or name the coin.`;
      const p = mine[0]!;
      const was = p.leverage!;
      // Less leverage (more margin) moves the rough liquidation further away: warn afresh against the new level.
      const next: Position = { ...p, leverage: m.leverage, liq: undefined, told: [] };
      this.open = this.open.map((x) => (x === p ? next : x));
      this.save();
      const liq = roughLiq(next);
      const px = await this.price(p.asset);
      const verb = m.leverage < was ? "Reduced" : m.leverage > was ? "Raised" : "Kept";
      const parts = [`🔧 ${verb}: ${p.asset} ${p.side} ${was}x → ${m.leverage}x, entry ${usd(p.entry)}.`];
      if (liq !== null) parts.push(`Rough liquidation now ${usd(liq)} (a ${(100 / m.leverage).toFixed(1)}% move from entry)${px === null ? "" : `; ${p.asset} is ${usd(px)}`}. The real level depends on your exchange's margin and fees: send "liq 47120" with its new number. I'll warn you again at ${m.leverage >= COVER_MIN_LEVERAGE ? "20%, " : ""}halfway and at 80%.`);
      return parts.join("\n");
    }
    const entry = m.entry ?? (await this.price(m.asset));
    if (entry === null) return `I couldn't get the ${m.asset} price just now. Send it again with your entry, e.g. "${text.trim()} @ 97000".`;
    if (m.entry !== null) {
      const px = await this.price(m.asset);
      if (px !== null && Math.abs(m.entry / px - 1) > 0.2) return `Entry ${usd(m.entry)} is far from the ${m.asset} price (${usd(px)}). Send it again with the right one.`;
    }
    const p: Position = {
      asset: m.asset, side: m.side, leverage: m.leverage, entry, openedAt: sentAt,
      endsAt: m.minutes === null ? null : sentAt + m.minutes * MIN,
      checkedTo: Math.ceil(sentAt / MIN) * MIN, told: [], messageId,
    };
    if (p.endsAt !== null && p.leverage === null) {
      p.levOpen = this.open.some((x) => x.leverage !== null && x.endsAt === null);
      if (paper) p.paper = true;
    }
    this.open.push(p);
    this.save();
    const liq = roughLiq(p);
    const parts = [`📝 Logged${p.paper === true ? " (paper, not placed)" : ""}: ${describe(p)}${p.endsAt === null ? "" : `, ends ${hhmm(p.endsAt)} UTC`}.`];
    if (p.levOpen !== undefined) parts.push(`Leverage open: ${p.levOpen ? "yes" : "no"}, kept for your record ("record" to see it).`);
    if (liq !== null) parts.push(`Rough liquidation ${usd(liq)} (a ${(100 / p.leverage!).toFixed(1)}% move against you); the real one is closer because of fees and margin. I'll warn you at ${p.leverage! >= COVER_MIN_LEVERAGE ? "20%, " : ""}halfway and at 80%.`);
    if (p.leverage === null) parts.push("I'll tell you how it ended.");
    parts.push('Send "closed" when you\'re out.');
    return parts.join("\n");
  }

  /** Every 4h for a position at 25x+: the chance it isn't liquidated by the next session open + 1h. */
  private async maybeGauge(p: Position, now: number): Promise<string | null> {
    if (p.leverage === null || p.leverage < GAUGE_MIN_LEVERAGE) return null;
    if (now - (p.lastGaugeAt ?? p.openedAt) < GAUGE_EVERY_MS) return null;
    const liq = roughLiq(p);
    if (liq === null) return null;
    let recent: Candle[];
    try {
      recent = await this.bars(`${p.asset}USDT`, 1000);
    } catch {
      return null;
    }
    const price = recent.sort((a, b) => a.openTime - b.openTime)[recent.length - 1]?.close;
    const sigma = perMinuteVol(recent);
    if (price === undefined || sigma === null) return null;
    const g = survivalGauge({ price, liq, sigmaPerMin: sigma, now });
    if (g === null) return null;
    if (this.gaugePath !== null) {
      const rec: GaugeRecord = { ts: now, asset: p.asset, side: p.side, leverage: p.leverage, entry: p.entry, liq, price, survival: g.survival, session: g.session, until: g.until };
      try {
        mkdirSync(dirname(this.gaugePath), { recursive: true });
        appendFileSync(this.gaugePath, JSON.stringify(rec) + "\n");
      } catch {
        // the gauge still goes out; calibration just misses this one
      }
    }
    const pct = Math.round(g.survival * 100);
    const meter = "█".repeat(Math.round(pct / 10)) + "░".repeat(10 - Math.round(pct / 10));
    return (
      `🧭 Survival gauge · ${describe(p)} · ${p.asset} ${usd(price)}, ${liqName(p)} ${usd(liq)} (${(g.distance * 100).toFixed(2)}% away)\n` +
      `${meter} ~${pct}% chance it isn't reached before ${hhmm(g.until)} UTC (${SESSION_NAME[g.session]} at ${hhmm(g.sessionAt)} UTC, plus its first hour).\n` +
      `Rough: recent volatility, ×1.4 for the open's first hour, no fees or funding. It tends to be optimistic in fast markets. Send "gauge" to see how past readings held up.`
    );
  }

  /** "gauge": how past survival readings turned out (private; only the owner can ask). */
  private async gaugeReport(now: number): Promise<string> {
    if (this.gaugePath === null || this.hist === null) return "Survival gauges aren't being logged here.";
    let lines: GaugeRecord[] = [];
    try {
      lines = readFileSync(this.gaugePath, "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as GaugeRecord);
    } catch {
      return "No survival gauges logged yet.";
    }
    const due = lines.filter((g) => g.until <= now);
    const rows: { survival: number; survived: boolean }[] = [];
    for (const g of due.slice(-200)) {
      try {
        const limit = Math.min(1000, Math.ceil((g.until - g.ts) / (5 * MIN)) + 2);
        const bars = await this.hist(`${g.asset}USDT`, g.until, limit);
        const t = touched(g.side, g.liq, bars, g.ts, g.until);
        if (t !== null) rows.push({ survival: g.survival, survived: !t });
      } catch {
        // skip one we can't price
      }
    }
    if (rows.length === 0) return `${lines.length} survival gauge(s) logged; none has reached its end time yet.`;
    const c = calibration(rows);
    const out = [`🧭 Survival gauge check · ${c.n} reading(s) resolved (${lines.length - due.length} still open)`];
    for (const b of c.buckets) if (b.n > 0) out.push(`  said ${b.label}: n=${b.n}, average said ${Math.round(b.predicted * 100)}%, actually survived ${Math.round(b.actual * 100)}%`);
    if (c.brier !== null) out.push(`Brier score ${c.brier.toFixed(3)} (0 is perfect; always saying 50% scores 0.25).`);
    out.push(
      c.n < 30
        ? "Too few to judge yet: about 30 resolved readings are needed before trusting it as a confidence filter."
        : c.buckets.every((b) => b.n < 5 || Math.abs(b.predicted - b.actual) <= 0.1)
          ? "Readings match what happened within 10 points: a candidate to use as a confidence filter for a trade idea."
          : "Readings are off by more than 10 points in at least one band: not reliable yet."
    );
    return out.join("\n");
  }

  /** Check every open position. Returns what to say, with the message to answer under. */
  async check(now: number): Promise<{ replyTo: number; text: string }[]> {
    const out: { replyTo: number; text: string }[] = [];
    const cache = new Map<string, Candle[]>();
    for (const p of [...this.open]) {
      const limit = Math.min(1000, Math.ceil((now - p.checkedTo) / MIN) + 5);
      const key = `${p.asset}:${limit}`;
      let bars = cache.get(key);
      if (bars === undefined) {
        try {
          bars = await this.bars(`${p.asset}USDT`, limit);
        } catch {
          continue; // checkedTo hasn't moved, so nothing is skipped
        }
        cache.set(key, bars);
      }
      // A cover idea only while no timed bet (a "DTE" play) is logged.
      const r = checkPosition(p, bars, now, { suggestCover: !this.silent && !this.open.some((x) => x.endsAt !== null) });
      this.open = r.done ? this.open.filter((x) => x !== p) : this.open.map((x) => (x === p ? r.next : x));
      for (const text of r.messages) out.push({ replyTo: p.messageId, text });
      if (r.result !== undefined) this.logResult(r.result);
      if (!r.done) {
        const g = await this.maybeGauge(r.next, now);
        if (g !== null) {
          this.open = this.open.map((x) => (x === r.next ? { ...x, lastGaugeAt: now } : x));
          // Silent: still logged for calibration, just not sent.
          if (!this.silent) out.push({ replyTo: p.messageId, text: g });
        }
      }
    }
    this.save();
    return out;
  }
}
