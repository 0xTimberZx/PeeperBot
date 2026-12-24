// Live watcher for the fade setup proven in `analysis/fade.ts`: CORE and a
// major (BTC / ETH) dumped together over the last 30 minutes → alert "bet UP
// on the major for 30 minutes". It never trades.
//
// Timing is the whole game here. The backtest enters at the 5m close; entering
// one bar (5 minutes) late costs 2–5 points of win rate — most of the edge. So
// the loop wakes a few seconds after every 5m close, an alert states how late
// it is, and a signal older than `maxLateSec` is skipped rather than sent.
//
// Every alert is journaled as pure intent (direction, prices, settle time) and
// never the outcome: `scoreFadeCalls` recomputes win/loss from price, so the
// live record can be checked against the backtest at any time.

import { readFileSync, writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fetchKlines, intervalMs, type Candle, type Interval } from "../feed/binance.js";
import { AlertDispatcher, formatAlert, type Alert } from "../alerts.js";
import { DEFAULT_FADE_PARAMS, type FadeParams } from "../analysis/fade.js";
import { bandAt, DEFAULT_BAND_PARAMS, type BandParams } from "../analysis/band.js";
import { wilsonLower } from "../analysis/leadLag.js";
import { vaBreakSignal } from "../analysis/vaBreakout.js";
import type { Dir } from "../analysis/prdtJournal.js";
import { FadeOutcomeLog, callKey, handleReplies, latestOutcomes, TelegramError, type TelegramInbox, type TgMessage } from "./fadeReplies.js";
import { FadeReviewLog, formatReviewMessage, reviewFadeCall } from "./fadeReview.js";
import { PURGE_ASK, WELCOME, parseCommand, purgeDone, type SubscriberStore } from "./subscribers.js";
import { OWNER_COMMANDS, PositionBook } from "./positions.js";
import { formatStreaks, streakHighlight, streakStats } from "../analysis/streaks.js";
import { describeGap, fmtPrice, gapAgainst, type GapState } from "../analysis/imbalance.js";
import {
  readStage, SandwichLog, sandwichMessage, stageChangeMessage, stageLine,
  type ConfidenceParams, type SandwichParams, type SandwichRecord, type Stage, type StageReading,
} from "./confidence.js";

export interface FadeSignal {
  /** Close time (ms) of the 5m bar that completed the setup = backtest entry. */
  barClose: number;
  bet: Dir;
  leadPct: number; // lead's move over the window (signed)
  ownPct: number; // target's move over the window (signed)
  signalClose: number; // target's close on the signal bar = backtest strike
}

/**
 * Is the setup live on the most recent CLOSED bar? Bars still forming at `now`
 * are ignored, and the two series are matched on bar time so a missing candle
 * can never pair CORE's bar with a different BTC bar.
 */
export function evaluateFadeSignal(
  lead: readonly Candle[],
  target: readonly Candle[],
  params: FadeParams,
  now: number
): FadeSignal | null {
  const leadByTime = new Map(lead.filter((c) => c.closeTime < now).map((c) => [c.openTime, c]));
  const bars = target.filter((c) => c.closeTime < now && leadByTime.has(c.openTime)).sort((a, b) => a.openTime - b.openTime);
  const w = params.windowBars;
  const last = bars[bars.length - 1];
  const prior = bars[bars.length - 1 - w];
  if (last === undefined || prior === undefined) return null;
  // The window must be contiguous: w bars back must be exactly w bar-lengths ago.
  const barMs = last.closeTime - last.openTime + 1;
  if (last.openTime - prior.openTime !== w * barMs) return null;
  const ownPct = last.close / prior.close - 1;
  const leadPct = leadByTime.get(last.openTime)!.close / leadByTime.get(prior.openTime)!.close - 1;
  const d = ownPct > 0 ? 1 : -1;
  if (params.side !== "both" && (params.side === "dump" ? d !== -1 : d !== 1)) return null;
  if (ownPct * d < params.ownMovePct || leadPct * d < params.leadMovePct) return null;
  return { barClose: last.closeTime, bet: d === 1 ? "DOWN" : "UP", leadPct, ownPct, signalClose: last.close };
}

/** One alerted call — intent only; the outcome is recomputed from price. */
export interface FadeCall {
  ts: number; // when the alert fired
  symbol: string;
  lead: string;
  bet: Dir;
  barClose: number;
  lateSec: number; // alert delay after the bar close
  signalClose: number; // backtest strike
  alertPrice: number; // price when the alert fired — what you could actually get
  settleAt: number; // ts + hold: when a bet placed on the alert settles
  holdMin: number;
  leadPct: number;
  ownPct: number;
  /** Telegram's id for the alert message, so a reply to it can be matched. */
  telegramMessageId?: number;
  /** Set on shadow calls: the id of the rule that would have fired. */
  rule?: string;
  /** Peeper 1.02: the confirm symbol's move over the same window (null = no data). */
  confirm?: { symbol: string; pct: number | null };
  /** The 24h band at the signal bar (null = not enough data; absent = filter off or older call). */
  band?: BandReading | null;
}

/**
 * Peeper 1.02 — a confirmation check, recorded on every alert and scored in
 * `--report`, never used to filter (yet). The question: did the confirm symbol
 * join the dump? Backtest (271 days to 2026-11-23, live rule, BTC+ETH): when
 * MSTR also fell ≥ 0.3% over the 30m window the call won 58.7% (57.8 / 60.4 /
 * 58.0% by period, n=921); when it didn't, 50.3% (n=320) — below breakeven.
 * Found by slicing after looking, so it is tracked before it may change alerts.
 */
export interface ConfirmCheck {
  id: string;
  symbol: string;
  /** "Joined" = moved at least this far (fraction) the same way as the target. */
  joinPct: number;
  /** Backtest win rates, for the report. */
  backtest: { joined: number; didnt: number };
}

export const MSTR_CONFIRM: ConfirmCheck = { id: "mstr", symbol: "MSTRUSDT", joinPct: 0.003, backtest: { joined: 0.587, didnt: 0.503 } };

/**
 * The confirm symbol's move over the signal's window, ending at `barClose`:
 * close of the bar that closed at `barClose` over the close `windowBars` bars
 * earlier. Null if either bar is missing.
 */
export function confirmMove(candles: readonly Candle[] | null, barClose: number, windowBars: number, barMs: number): number | null {
  if (candles === null) return null;
  const end = candles.find((c) => c.closeTime === barClose);
  const start = candles.find((c) => c.closeTime === barClose - windowBars * barMs);
  if (end === undefined || start === undefined || !(start.close > 0)) return null;
  return end.close / start.close - 1;
}

const NY_TIME = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour12: false, hour: "2-digit", minute: "2-digit", weekday: "short" });

/**
 * True during the NY stock open window, 09:00–10:30 New York time on weekdays
 * (DST handled by the time zone). US market holidays are not excluded.
 *
 * Backtest (540 days, live rule, BTC+ETH): alerts in this window won 52.7%
 * (n=165; 42.4 / 66.2 / 43.8% by period) — breakeven — against 57.1% at other
 * times. Explosive moves at the open tend to keep going rather than snap back.
 * 08:00–09:00 ET (US data) did well (63.8%, n=58), so it is not included.
 */
export function inNyOpenWindow(ts: number): boolean {
  const p = Object.fromEntries(NY_TIME.formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  if (p["weekday"] === "Sat" || p["weekday"] === "Sun") return false;
  const m = (Number(p["hour"]) % 24) * 60 + Number(p["minute"]);
  return m >= 540 && m < 630;
}

export const NY_OPEN_CAUTION =
  "⚠️ NY open (09:00–10:30 ET): no real edge at this hour in testing (53% won vs 57% other times) — moves here tend to keep going. Skip or bet smaller.";

/**
 * The average entry price of this coin's calls in the same direction over the
 * last 24 hours (before `now`), next to the current price — so you can see if
 * this entry is higher or lower than the bot's recent calls.
 */
export function recentCallsLine(calls: readonly FadeCall[], symbol: string, bet: Dir, price: number, now: number): string {
  const sym = symbol.replace(/USDT$/, "");
  const recent = calls.filter((c) => c.symbol === symbol && c.bet === bet && c.rule === undefined && c.ts < now && now - c.ts <= 86_400_000 && c.alertPrice > 0);
  if (recent.length === 0) return `First ${bet} call on ${sym} in the last 24h.`;
  const avg = recent.reduce((a, c) => a + c.alertPrice, 0) / recent.length;
  const vs = price / avg - 1;
  const where = Math.abs(vs) < 0.0005 ? "about the same" : `${Math.abs(vs * 100).toFixed(2)}% ${vs > 0 ? "higher" : "lower"}`;
  return `Avg ${bet} entry, last 24h: ${fmtPrice(avg)} (${recent.length} call${recent.length === 1 ? "" : "s"}) · now ${fmtPrice(price)}, ${where}.`;
}

/**
 * Near the 24h low — the band filter from `analysis/band.ts`, as tested: an UP
 * fade call whose signal-bar close sits in the bottom `prox` of the last 24h
 * range, where that low has NOT been retested since it formed.
 *
 * Backtest (two 540-day windows, Dec 2023 → Nov 2026, live rule, BTC+ETH):
 * these calls won 59.6% (n=1,250) against about 55% for the other fade calls.
 * Above breakeven in 11 of 12 period thirds, but only 5 of 12 cleared the 95%
 * floor, and Dec 2024 → Jun 2025 was flat (BTC 52.9%, ETH 51.6%). A tilt, not
 * a proven edge on its own — so by default it tags alerts rather than blocking
 * the others, which still win above breakeven.
 */
export interface NearLowFilter {
  /** off = not computed · tag = mark matching alerts · only = send matching alerts only. */
  mode: "off" | "tag" | "only";
  band: BandParams;
  /** Backtest win rates, for the alert and the report. */
  backtest: { nearLow: number; other: number };
}

export const NEAR_LOW_FILTER: NearLowFilter = {
  // "tag", not "only": the near-low slice is unproven (it flips sign between a
  // 30m and a 15m hold and failed its out-of-sample test), while the plain fade
  // setup holds at 30m. So every fade call is sent; near-low ones are marked and
  // scored separately until the live record can judge them.
  mode: "tag",
  band: { ...DEFAULT_BAND_PARAMS, prox: 0.1, tol: 0.002 },
  backtest: { nearLow: 0.596, other: 0.55 },
};

/** The 24h band as recorded on a call. */
export interface BandReading {
  /** Close's place in the 24h range: 0 = at the low, 1 = at the high. */
  pos: number;
  nearLow: boolean;
  lowRetested: boolean;
}

/** The band at the signal bar (closing at `barClose`), or null without a full 24h of bars. */
export function bandReading(candles: readonly Candle[], barClose: number, p: BandParams): BandReading | null {
  const sorted = [...candles].sort((a, b) => a.openTime - b.openTime);
  const i = sorted.findIndex((c) => c.closeTime === barClose);
  if (i < 0) return null;
  const s = bandAt(sorted, i, p);
  return s === null ? null : { pos: s.pos, nearLow: s.nearLow, lowRetested: s.lowRetested };
}

/** Is this the tested near-low setup? Null when the band is unknown. */
export function isNearLowCall(call: { bet: Dir; band?: BandReading | null }): boolean | null {
  if (call.band === null || call.band === undefined) return null;
  return call.bet === "UP" && call.band.nearLow && !call.band.lowRetested;
}

/**
 * Top of the 24h range: fade calls whose signal bar closed in the top fifth.
 * Backtest (same two 540-day windows, BTC+ETH): 48.6% won (n=356) — the
 * weakest slice, below breakeven — but mixed by period third (7 of 12 below
 * breakeven, 5 above, all on small samples), so it earns a caution, not a skip.
 * Only seen when near-low calls are not the only ones sent.
 */
export const TOP_OF_RANGE = { minPos: 0.8, backtest: 0.486 };

/** Shadow-journal rule id for fade calls held back because they weren't near the 24h low. */
export const SKIPPED_NOT_NEAR_LOW = "not-near-low";

export function isTopOfRange(band: BandReading | null | undefined): boolean {
  return band !== null && band !== undefined && band.pos >= TOP_OF_RANGE.minPos;
}

export const TOP_OF_RANGE_CAUTION = `⚠️ Top of the 24h range: the weakest spot in testing (${(TOP_OF_RANGE.backtest * 100).toFixed(0)}% won) — skip or bet smaller.`;

export function nearLowLine(f: NearLowFilter): string {
  return (
    `📍 Near the 24h low (bottom ${(f.band.prox * 100).toFixed(0)}% of the range). Tracked, not proven: ` +
    `${(f.backtest.nearLow * 100).toFixed(0)}% vs ~${(f.backtest.other * 100).toFixed(0)}% in one test, but it didn't hold on a 15-min hold or in every period.`
  );
}

/** What `losingCallsLine` needs from a post-settle review. */
export interface SettledCall {
  symbol: string;
  bet: Dir;
  alertTs: number;
  finalPct: number; // in the bet's favour; ≤ 0 = lost (a flat settle loses)
  settlePrice: number;
}

/**
 * Where this coin's losing calls in the same direction settled since
 * `fromTs`: their average settle price, and where the price is now. On an UP
 * signal that is roughly where failed bounces ended. Null when there are none.
 */
export function losingCallsLine(calls: readonly SettledCall[], symbol: string, bet: Dir, fromTs: number, price: number): string | null {
  const lost = calls.filter((c) => c.symbol === symbol && c.bet === bet && c.alertTs >= fromTs && c.finalPct <= 0 && c.settlePrice > 0);
  if (lost.length === 0) return null;
  const avg = lost.reduce((a, c) => a + c.settlePrice, 0) / lost.length;
  const since = new Date(fromTs).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const vs = price / avg - 1;
  const where = Math.abs(vs) < 0.0005 ? "about the same" : `${Math.abs(vs * 100).toFixed(1)}% ${vs > 0 ? "higher" : "lower"}`;
  return `Losing ${bet} calls since ${since} settled at ${fmtPrice(avg)} on average (${lost.length} call${lost.length === 1 ? "" : "s"}) · now ${where}.`;
}

/** Did the confirm symbol join the move (same direction as the target, by at least `joinPct`)? */
export function confirmJoined(call: Pick<FadeCall, "bet" | "confirm">, joinPct: number): boolean | null {
  const pct = call.confirm?.pct;
  if (pct === null || pct === undefined) return null;
  // An UP bet fades a dump: joining means the confirm symbol fell too.
  return call.bet === "UP" ? pct <= -joinPct : pct >= joinPct;
}

export class FadeJournal {
  constructor(private readonly path: string) {}

  append(call: FadeCall): void {
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, JSON.stringify(call) + "\n");
  }

  readAll(): FadeCall[] {
    let raw = "";
    try {
      raw = readFileSync(this.path, "utf8");
    } catch {
      return [];
    }
    const out: FadeCall[] = [];
    for (const line of raw.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try {
        out.push(JSON.parse(t) as FadeCall);
      } catch {
        // Skip a corrupt line rather than losing the whole history to it.
      }
    }
    return out;
  }
}

export interface FadeScore {
  settled: number;
  pending: number;
  wins: number;
  winRate: number;
  wilsonLow: number;
  bySymbol: Record<string, { n: number; wins: number }>;
  /** Price-scored result per settled call, keyed `SYMBOL@barClose`. */
  byCall: Record<string, boolean>;
}

/**
 * Score journaled calls PRDT-style: settle price vs the price at the alert, a
 * flat settle is a loss. `priceAt(symbol, ts)` returns null when unknown.
 */
export async function scoreFadeCalls(
  calls: readonly FadeCall[],
  now: number,
  priceAt: (symbol: string, ts: number) => Promise<number | null>
): Promise<FadeScore> {
  const score: FadeScore = { settled: 0, pending: 0, wins: 0, winRate: 0, wilsonLow: 0, bySymbol: {}, byCall: {} };
  for (const c of calls) {
    const settle = c.settleAt <= now ? await priceAt(c.symbol, c.settleAt) : null;
    if (settle === null) {
      score.pending++;
      continue;
    }
    const won = c.bet === "UP" ? settle > c.alertPrice : settle < c.alertPrice;
    score.byCall[`${c.symbol}@${c.barClose}`] = won;
    const s = (score.bySymbol[c.symbol] ??= { n: 0, wins: 0 });
    s.n++;
    score.settled++;
    if (won) {
      s.wins++;
      score.wins++;
    }
  }
  score.winRate = score.settled === 0 ? 0 : score.wins / score.settled;
  score.wilsonLow = wilsonLower(score.wins, score.settled);
  return score;
}

/**
 * A candidate rule tracked live without alerting: every setup is journaled and
 * scored like a real call, but nothing is sent. It earns an alert only once its
 * live record backs up the backtest.
 */
export interface ShadowRule {
  id: string;
  label: string;
  lead: string;
  params: FadeParams;
  /** Backtest win rate per target, for the report. */
  backtest: Record<string, number>;
  /**
   * Only count a setup whose 5m bar closes on a multiple of this many minutes
   * (60 = on the hour) — for venues whose bets open on a fixed clock, so the
   * strike is the window's open price. Absent = any close.
   */
  alignMin?: number;
  /**
   * A rule that reads only the target's own bars (no lead). When set, the lead
   * is not fetched; `params.holdBars` is still the hold. Each bet direction is
   * tracked as its own position, so an up and a down setup can overlap.
   */
  signal?: (target: readonly Candle[], now: number) => FadeSignal | null;
  /** 5m bars of the target the `signal` rule needs. */
  targetBars?: number;
}

export interface FadeWatchConfig {
  lead: string;
  targets: string[];
  interval: Interval;
  params: FadeParams;
  /** Skip (don't send) a signal discovered more than this long after its bar closed. */
  maxLateSec: number;
  /** Wake this many seconds after each bar close, giving the exchange time to print it. */
  wakeOffsetSec: number;
  statePath: string | null;
  journalPath: string | null;
  /** Where your Telegram replies (won / lost / missed) are logged. */
  outcomesPath: string | null;
  /** Where the post-settle review of each call is logged. */
  reviewsPath: string | null;
  /** Share of backtest trades per target that were blowouts, quoted when one happens live. */
  backtestBlowoutRate: Record<string, number>;
  /** Backtest win rate to quote in the alert, per target. */
  backtest: Record<string, number>;
  breakeven: number;
  /** Minutes after settle with no reply before a call counts as missed. */
  autoMissAfterMin: number;
  /** Warn under an open call once it is this far (fraction) against the bet. */
  againstPct: number;
  /** Candidate rules logged without alerting. Empty = none. */
  shadowRules: ShadowRule[];
  shadowJournalPath: string | null;
  /** When the bot earns (and loses) confidence, judged on its own settled calls. */
  confidence: ConfidenceParams;
  /** The dip sandwich: alerted only while confident, logged always. */
  sandwich: SandwichParams;
  sandwichesPath: string | null;
  /** Positions the owner reports in chat ("10x long", "down 30m"). Unset / null = not read. */
  positionsPath?: string | null;
  /** Peeper 1.02: recorded on each alert, never filters. Null = off. */
  confirm: ConfirmCheck | null;
  /** Add the NY open caution to alerts (and sandwiches) fired 09:00–10:30 ET. */
  nyOpenCaution: boolean;
  /** Near the 24h low: tag (or keep only) the stronger fade setups. Absent = off. */
  nearLow?: NearLowFilter;
  /**
   * Quiet: short bet alerts, and no "bet losing" warnings, review replies or
   * stage-change messages (all still logged). Sandwich bets and answers to
   * your replies are still sent.
   */
  quiet?: boolean;
  /** Show where losing calls settled since this time (ms). Null/absent = off. */
  lossFrom?: number | null;
}

/** What the fade watch needs from the imbalance watch to explain a call going against you. */
export interface ImbalanceSource {
  context(symbol: string, now?: number): Promise<{ states: GapState[]; atr4h: number } | null>;
}

interface FadeState {
  /** Per target: bar-close time until which a position from the last alert is open. */
  openUntil: Record<string, number>;
  /** Per target: the last signal bar already handled (alerted or skipped as stale). */
  handled: Record<string, number>;
  /** Next Telegram update id to read, so replies are processed once. */
  tgOffset?: number;
  /** Calls already warned about going against you (callKey → when). */
  warned?: Record<string, number>;
  /** Confidence stage, and since when. Absent = skeptical. */
  stage?: Stage;
  stageSince?: number;
  /** Calls whose sandwich already triggered (callKey → when). */
  sandwiched?: Record<string, number>;
}

type Fetch = (symbol: string, interval: Interval, limit: number, endTime?: number) => Promise<Candle[]>;

/** How often open calls are checked for a sandwich. */
const SANDWICH_CHECK_MS = 60_000;

/** Calls that settled longer ago than this are not reviewed by the live loop (use --review). */
const REVIEW_MAX_AGE_MS = 6 * 3_600_000;

const pct = (x: number): string => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(2)}%`;
/** For messages: a real minus sign, and one decimal unless the move is small. */
export const signedPct = (x: number): string => `${x >= 0 ? "+" : "−"}${Math.abs(x * 100).toFixed(Math.abs(x) < 0.001 ? 2 : 1)}%`;
const hhmm = (t: number): string => new Date(t).toISOString().slice(11, 16);

export class FadeWatcher {
  private running = false;
  private state: FadeState = { openUntil: {}, handled: {} };
  private readonly journal: FadeJournal | null;
  private readonly outcomes: FadeOutcomeLog | null;
  private readonly reviews: FadeReviewLog | null;
  private readonly shadowJournal: FadeJournal | null;
  private readonly sandwiches: SandwichLog | null;
  private readonly positions: PositionBook | null;
  private nextSandwichCheck = 0;
  /** /purge asked, waiting for "/purge confirm": chat id → when asked. */
  private readonly purgeAsked = new Map<string, number>();

  constructor(
    private readonly cfg: FadeWatchConfig,
    private readonly dispatcher: AlertDispatcher,
    private readonly fetch: Fetch = (symbol, interval, limit, endTime) =>
      fetchKlines({ symbol, interval, limit, ...(endTime === undefined ? {} : { endTime }) }),
    /** Reads your won / lost / missed replies. Null = replies are not read. */
    private readonly inbox: TelegramInbox | null = null,
    /** Gap map for "going against you" warnings. Null = warn without imbalance levels. */
    private readonly imbalance: ImbalanceSource | null = null,
    /** People who get the alerts by direct message. Null = owner chat only. */
    private readonly subscribers: SubscriberStore | null = null
  ) {
    this.journal = cfg.journalPath ? new FadeJournal(cfg.journalPath) : null;
    this.outcomes = cfg.outcomesPath ? new FadeOutcomeLog(cfg.outcomesPath) : null;
    this.reviews = cfg.reviewsPath ? new FadeReviewLog(cfg.reviewsPath) : null;
    this.shadowJournal = cfg.shadowJournalPath ? new FadeJournal(cfg.shadowJournalPath) : null;
    this.sandwiches = cfg.sandwichesPath ? new SandwichLog(cfg.sandwichesPath) : null;
    this.positions = cfg.positionsPath && inbox !== null ? new PositionBook(
            cfg.positionsPath,
            (symbol, limit) => this.fetch(symbol, "1m", limit),
            /positions\.json$/.test(cfg.positionsPath) ? cfg.positionsPath.replace(/positions\.json$/, "position-gauges.jsonl") : `${cfg.positionsPath}.gauges.jsonl`,
            (symbol, endTime, limit) => this.fetch(symbol, "5m", limit, endTime)
          ) : null;
  }

  /** A chat that can never be reached again: the person blocked the bot or deleted their account. */
  private static isGone(err: unknown): boolean {
    const e = err as TelegramError;
    return e instanceof TelegramError && (e.status === 403 || (e.status === 400 && /chat not found|user is deactivated/i.test(e.message)));
  }

  /** Send to one subscriber; if they blocked the bot, delete their data. Returns the message id. */
  private async sendToSubscriber(chatId: string, text: string, replyTo?: number): Promise<number | undefined> {
    if (this.inbox === null || this.subscribers === null) return undefined;
    const clean = hideLeadFrom(text, this.cfg.lead);
    if (clean !== text) console.error("[fadewatch] a subscriber message named the lead — those lines were dropped");
    if (clean.trim() === "") return undefined;
    try {
      return await this.inbox.sendTo(chatId, clean, replyTo);
    } catch (err) {
      if (FadeWatcher.isGone(err)) {
        this.subscribers.purge(chatId);
        console.log("[fadewatch] a subscriber blocked the bot — their data was deleted");
      } else {
        console.error("[fadewatch] could not message a subscriber:", (err as Error).message);
      }
      return undefined;
    }
  }

  /** A new alert: send it to every subscriber and remember where it went. */
  private async broadcastAlert(alert: Alert, key: string, now: number): Promise<void> {
    if (this.subscribers === null) return;
    const text = formatAlert(alert);
    for (const sub of this.subscribers.list()) {
      if (sub.chatId === this.inbox?.chatId) continue;
      const id = await this.sendToSubscriber(sub.chatId, text);
      if (id !== undefined) this.subscribers.recordDelivery({ key, chatId: sub.chatId, messageId: id, ts: now }, now);
    }
  }

  /** A follow-up on an alert (review, warning, second bet): under each subscriber's own copy of it. */
  private async followUpSubscribers(call: FadeCall, textFor: (chatId: string) => string): Promise<void> {
    if (this.subscribers === null) return;
    for (const d of this.subscribers.deliveriesOf(callKey(call))) await this.sendToSubscriber(d.chatId, textFor(d.chatId), d.messageId);
  }

  /** A bot-wide note (e.g. confidence changed): to every subscriber. */
  private async broadcastInfo(text: string): Promise<void> {
    if (this.subscribers === null) return;
    for (const sub of this.subscribers.list()) if (sub.chatId !== this.inbox?.chatId) await this.sendToSubscriber(sub.chatId, text);
  }

  /** /start, /stop, /purge, /help from any chat. Returns true if the message was a command. */
  private async handleCommand(m: TgMessage, now: number): Promise<boolean> {
    const cmd = parseCommand(m.text);
    if (cmd === null || this.inbox === null) return false;
    const isOwner = m.chatId === this.inbox.chatId;
    let text: string;
    if (cmd === "streak") {
      text = this.streakReport();
    } else if (isOwner) {
      text =
        cmd === "purge" || cmd === "purge-confirm"
          ? "This is the owner chat: it always gets every alert, and your record lives in the bot's main log, so /purge doesn't apply here."
          : cmd === "help"
            ? OWNER_COMMANDS
            : "This is the owner chat — you already get every alert. Others can press Start on the bot to get them by direct message.";
    } else if (this.subscribers === null) {
      text = "Direct-message alerts aren't switched on for this bot yet. Nothing about you has been stored.";
    } else if (cmd === "start" || cmd === "help") {
      if (cmd === "start") this.subscribers.add(m.chatId, now);
      text = WELCOME;
    } else if (cmd === "stop") {
      text = this.subscribers.remove(m.chatId)
        ? "🔕 Stopped. You won't get alerts any more; your record is kept. /start to come back, /purge to delete everything."
        : "You weren't subscribed. /start to get alerts.";
    } else if (cmd === "purge") {
      this.purgeAsked.set(m.chatId, now);
      text = PURGE_ASK;
    } else {
      const asked = this.purgeAsked.get(m.chatId);
      if (asked === undefined || now - asked > 10 * 60_000) {
        text = "Send /purge first, then /purge confirm within 10 minutes.";
      } else {
        this.purgeAsked.delete(m.chatId);
        text = purgeDone(this.subscribers.purge(m.chatId));
        console.log("[fadewatch] a subscriber purged their data");
      }
    }
    try {
      if (isOwner) await this.inbox.reply(m.messageId, text);
      else await this.inbox.sendTo(m.chatId, text, m.messageId);
    } catch (err) {
      console.error("[fadewatch] could not answer a command:", (err as Error).message);
    }
    return true;
  }

  /** A subscriber's won / lost / missed reply: logged to their own record only. */
  private async handleSubscriberReplies(chatId: string, messages: TgMessage[]): Promise<void> {
    if (this.subscribers === null || this.journal === null || this.inbox === null) return;
    const calls = this.journal.readAll();
    const byKey = new Map(calls.map((c) => [callKey(c), c]));
    const map = new Map<number, FadeCall>();
    for (const [mid, key] of this.subscribers.messagesOf(chatId)) {
      const c = byKey.get(key);
      if (c !== undefined) map.set(mid, c);
    }
    const mine = calls.filter((c) => [...map.values()].includes(c));
    const actions = handleReplies(messages, mine, this.subscribers.outcomesOf(chatId), chatId, map);
    for (const a of actions) {
      if (a.outcome !== undefined) this.subscribers.addOutcome(chatId, a.outcome);
      await this.sendToSubscriber(chatId, a.text, a.replyTo);
    }
  }

  /** The /streak reply: streaks of the bot's own settled calls, price-scored. */
  streakReport(): string {
    const first = this.reviews?.readAll().reduce((m, r) => Math.min(m, r.alertTs), Infinity);
    return formatStreaks(streakStats(this.settledResults()), first === undefined || first === Infinity ? null : first);
  }

  /** Settled results, oldest first, from the post-settle reviews (a win = finished in the bet's favour). */
  settledResults(): boolean[] {
    if (this.reviews === null) return [];
    return this.reviews
      .readAll()
      .slice()
      .sort((a, b) => a.alertTs - b.alertTs)
      .map((r) => r.finalPct > 0);
  }

  /** Where the bot stands now, without changing anything. */
  confidence(): StageReading {
    return readStage(this.state.stage ?? "skeptical", this.settledResults(), this.cfg.confidence);
  }

  /** Re-read the record; on a stage change, persist it and say why. */
  async updateStage(now: number): Promise<StageReading> {
    const prev = this.state.stage ?? "skeptical";
    const r = this.confidence();
    if (r.stage === prev) return r;
    this.state.stage = r.stage;
    this.state.stageSince = now;
    this.persist();
    const text = stageChangeMessage(prev, r, this.cfg.confidence, this.cfg.sandwich.enabled);
    console.log(`[fadewatch] stage ${prev} → ${r.stage} (last ${this.cfg.confidence.window}: ${r.wins} won)`);
    if (this.cfg.quiet === true) return r;
    const note: Alert = {
      symbol: this.cfg.targets.join("/"), timeframeMin: Math.round((this.cfg.params.holdBars * this.barMs) / 60_000), direction: "UP",
      confidence: r.rate ?? 0, entryPrice: 0, reason: text, strategy: "fade-confidence", live: false, ts: now, kind: "info",
    };
    try {
      await this.dispatcher.dispatch(note);
    } catch (err) {
      console.error("[fadewatch] could not send the stage change:", (err as Error).message);
    }
    await this.broadcastInfo(formatAlert(note));
    return r;
  }

  /**
   * The dip sandwich: for each open call in its first `withinMin` minutes whose
   * price is now `dipPct` or more against the bet, log a second bet at the
   * current price that settles with the first. Sent only while confident;
   * logged while skeptical so the record builds either way. Once per call.
   */
  async checkSandwiches(now: number): Promise<number> {
    const sw = this.cfg.sandwich;
    if (this.journal === null || !sw.enabled || !(sw.dipPct > 0)) return 0;
    const done = (this.state.sandwiched ??= {});
    for (const [k, t] of Object.entries(done)) if (now - t > 86_400_000) delete done[k];
    const candidates = this.journal
      .readAll()
      .filter((c) => c.ts <= now && now - c.ts <= sw.withinMin * 60_000 && now < c.settleAt && done[callKey(c)] === undefined && c.alertPrice > 0);
    if (candidates.length === 0) return 0;
    const stage = this.state.stage ?? "skeptical";
    let triggered = 0;
    const prices = new Map<string, number | null>();
    for (const call of candidates) {
      if (!prices.has(call.symbol)) {
        const cs = await this.fetch(call.symbol, "1m", 2);
        prices.set(call.symbol, cs[cs.length - 1]?.close ?? null);
      }
      const price = prices.get(call.symbol);
      if (price === null || price === undefined) continue;
      const against = call.bet === "UP" ? (call.alertPrice - price) / call.alertPrice : (price - call.alertPrice) / call.alertPrice;
      if (against < sw.dipPct) continue;
      done[callKey(call)] = now;
      triggered++;
      const send = stage === "confident";
      const rec: SandwichRecord = {
        ts: now, symbol: call.symbol, barClose: call.barClose, bet: call.bet, firstEntry: call.alertPrice, strike: price,
        settleAt: call.settleAt, minutesLeft: Math.max(1, Math.round((call.settleAt - now) / 60_000)), stage, sent: send,
      };
      this.sandwiches?.append(rec);
      this.persist();
      if (!send) {
        console.log(`[fadewatch] ${call.symbol}: sandwich setup (${(against * 100).toFixed(2)}% against) logged — skeptical, not sent`);
        continue;
      }
      console.log(`[fadewatch] ${call.symbol}: sandwich setup (${(against * 100).toFixed(2)}% against) — alert sent`);
      const text =
        sandwichMessage(rec, { pay: 1 / this.cfg.breakeven }) +
        (this.cfg.nyOpenCaution && inNyOpenWindow(now) ? `\n⚠️ NY open: moves at this hour tend to keep going — a second bet doubles the risk.` : "");
      try {
        if (this.inbox !== null && call.telegramMessageId !== undefined) await this.inbox.reply(call.telegramMessageId, text);
        else
          await this.dispatcher.dispatch({
            symbol: call.symbol, timeframeMin: rec.minutesLeft, direction: call.bet, confidence: 0, entryPrice: price,
            reason: text, strategy: "fade-sandwich", live: false, ts: now, kind: "info",
          });
      } catch (err) {
        console.error("[fadewatch] could not send a sandwich alert:", (err as Error).message);
      }
      await this.followUpSubscribers(call, () => text);
    }
    return triggered;
  }

  /** Follow the positions the owner reported. Never logs them: job logs are public. */
  private async checkPositions(now: number): Promise<void> {
    if (this.positions === null || this.inbox === null || this.positions.count === 0) return;
    for (const m of await this.positions.check(now)) await this.inbox.reply(m.replyTo, m.text);
  }

  /** Run the sandwich, position and tip checks if a minute has passed since the last one. Never throws. */
  /** Extra once-a-minute jobs (e.g. option snapshots). Each must never throw. */
  private readonly sideTasks: ((now: number) => Promise<unknown>)[] = [];

  /** Run `task` about once a minute alongside the watch. It must handle its own errors. */
  addSideTask(task: (now: number) => Promise<unknown>): void {
    this.sideTasks.push(task);
  }

  private async maybeCheckSandwiches(): Promise<void> {
    const now = Date.now();
    if (now < this.nextSandwichCheck) return;
    this.nextSandwichCheck = now + SANDWICH_CHECK_MS;
    for (const task of this.sideTasks) {
      try {
        await task(now);
      } catch (err) {
        console.error("[fadewatch] side task failed:", (err as Error).message);
      }
    }
    try {
      await this.checkSandwiches(now);
    } catch (err) {
      console.error("[fadewatch] sandwich check failed:", (err as Error).message);
    }
    try {
      await this.checkPositions(now);
    } catch (err) {
      console.error("[fadewatch] position check failed:", (err as Error).message);
    }
    try {
      await this.sendQuietTips(now);
    } catch (err) {
      console.error("[fadewatch] tip check failed:", (err as Error).message);
    }
  }

  /**
   * Subscribers (never the owner) who've had no alert for 24 hours get one
   * tip about using the bot; at most one per quiet stretch, each tip once.
   */
  async sendQuietTips(now: number): Promise<number> {
    if (this.subscribers === null || this.inbox === null || this.cfg.quiet === true) return 0;
    let sent = 0;
    for (const { chatId, tip } of this.subscribers.dueForTip(now)) {
      if (chatId === this.inbox.chatId) continue;
      const id = await this.sendToSubscriber(chatId, tip);
      if (id === undefined) continue; // failed (or they blocked the bot and were purged): try again later
      this.subscribers.markTipSent(chatId, now);
      sent++;
    }
    if (sent > 0) console.log(`[fadewatch] sent a quiet-day tip to ${sent} subscriber(s)`);
    return sent;
  }

  /**
   * Evaluate the shadow rules on the bar that just closed and journal any setup.
   * Never sends or prints anything (quiet until you ask: `--report --shadow`). Uses the same one-position-at-a-time and lateness
   * rules as real alerts, so its record is comparable.
   */
  async evaluateShadow(now: number, targets: ReadonlyMap<string, readonly Candle[]>): Promise<number> {
    if (this.shadowJournal === null || this.cfg.shadowRules.length === 0) return 0;
    const expectedClose = Math.floor(now / this.barMs) * this.barMs - 1;
    let logged = 0;
    for (const rule of this.cfg.shadowRules) {
      const own = rule.signal;
      const lead = own === undefined ? await this.fetch(rule.lead, this.cfg.interval, rule.params.windowBars + 4) : [];
      if (own === undefined && !lead.some((c) => c.closeTime === expectedClose)) {
        continue;
      }
      const holdMs = rule.params.holdBars * this.barMs;
      for (const [symbol, given] of targets) {
        let candles = given;
        if (own !== undefined && rule.targetBars !== undefined && given.length < rule.targetBars) {
          candles = await this.fetch(symbol, this.cfg.interval, rule.targetBars);
        }
        if (own !== undefined && !candles.some((c) => c.closeTime === expectedClose)) continue;
        const sig = own === undefined ? evaluateFadeSignal(lead, candles, rule.params, now) : own(candles, now);
        if (sig === null) continue;
        if (rule.alignMin !== undefined && (sig.barClose + 1) % (rule.alignMin * 60_000) !== 0) continue;
        const key = own === undefined ? `${rule.id}:${symbol}` : `${rule.id}:${symbol}:${sig.bet}`;
        if ((this.state.handled[key] ?? 0) >= sig.barClose) continue;
        this.state.handled[key] = sig.barClose;
        if (sig.barClose < (this.state.openUntil[key] ?? 0)) continue;
        const lateSec = Math.max(0, Math.round((now - sig.barClose) / 1000));
        if (lateSec > this.cfg.maxLateSec) continue;
        this.state.openUntil[key] = sig.barClose + holdMs;
        const alertPrice = candles[candles.length - 1]?.close ?? sig.signalClose;
        this.shadowJournal.append({
          ts: now, symbol, lead: rule.lead, bet: sig.bet, barClose: sig.barClose, lateSec, signalClose: sig.signalClose,
          alertPrice, settleAt: now + holdMs, holdMin: Math.round(holdMs / 60_000), leadPct: sig.leadPct, ownPct: sig.ownPct, rule: rule.id,
        });
        logged++;
      }
    }
    this.persist();
    return logged;
  }

  /**
   * Review every call that has settled and not been reviewed yet: grade how it
   * played out and, with `notify`, reply under the original alert. Calls whose
   * candles are not complete yet are left for the next pass.
   */
  async reviewSettled(now: number, opts: { notify?: boolean; maxAgeMs?: number } = {}): Promise<number> {
    if (this.journal === null || this.reviews === null) return 0;
    const notify = opts.notify ?? this.cfg.quiet !== true;
    const maxAge = opts.maxAgeMs ?? REVIEW_MAX_AGE_MS;
    const done = new Set(this.reviews.readAll().map((r) => callKey(r)));
    // A minute and a half after the settle, so the last 1m candle has printed.
    const due = this.journal.readAll().filter((c) => !done.has(callKey(c)) && c.settleAt + 90_000 <= now && now - c.settleAt <= maxAge);
    if (due.length === 0) return 0;
    const answers = this.outcomes === null ? new Map() : latestOutcomes(this.outcomes.readAll());
    let reviewed = 0;
    for (const call of due) {
      let review;
      try {
        review = await reviewFadeCall(call, call.lead, this.fetch);
      } catch (err) {
        console.error(`[fadewatch] review of ${callKey(call)} failed:`, (err as Error).message);
        continue;
      }
      if (review === null) continue; // candles not complete yet: next pass
      this.reviews.append({ ...review, reviewedAt: now, symbol: call.symbol, barClose: call.barClose, bet: call.bet, alertTs: call.ts, entryPrice: call.alertPrice });
      reviewed++;
      const text = formatReviewMessage(call, review, {
        lead: call.lead,
        leadMovePct: this.cfg.params.leadMovePct,
        ...(this.cfg.backtestBlowoutRate[call.symbol] === undefined ? {} : { backtestBlowoutRate: this.cfg.backtestBlowoutRate[call.symbol]! }),
        ...(answers.has(callKey(call)) ? { yourAnswer: answers.get(callKey(call)) } : {}),
      });
      console.log(`[fadewatch] reviewed ${call.symbol} @${hhmm(call.ts)} UTC → ${review.grade}`);
      if (!notify) continue;
      try {
        if (this.inbox !== null && call.telegramMessageId !== undefined) await this.inbox.reply(call.telegramMessageId, text);
        else
          await this.dispatcher.dispatch({
            symbol: call.symbol, timeframeMin: call.holdMin, direction: call.bet, confidence: 0, entryPrice: call.alertPrice,
            reason: text, strategy: "fade-review", live: false, ts: now, kind: "info",
          });
      } catch (err) {
        console.error("[fadewatch] could not send a review:", (err as Error).message);
      }
      const subs = this.subscribers;
      await this.followUpSubscribers(call, (chatId) => {
        const theirs = subs === null ? undefined : latestOutcomes(subs.outcomesOf(chatId)).get(callKey(call));
        return formatReviewMessage(call, review, {
          lead: call.lead,
          leadMovePct: this.cfg.params.leadMovePct,
          ...(this.cfg.backtestBlowoutRate[call.symbol] === undefined ? {} : { backtestBlowoutRate: this.cfg.backtestBlowoutRate[call.symbol]! }),
          ...(theirs === undefined ? {} : { yourAnswer: theirs }),
          hideLead: true,
        });
      });
    }
    return reviewed;
  }

  /**
   * Read new Telegram messages, log any result you reported and answer it.
   * `waitSec` > 0 long-polls, so a reply is acknowledged within seconds.
   */
  async checkReplies(waitSec: number): Promise<void> {
    if (this.inbox === null || this.journal === null || this.outcomes === null) return;
    const { messages, next } = await this.inbox.poll(this.state.tgOffset ?? 0, waitSec);
    if (next !== (this.state.tgOffset ?? 0)) {
      this.state.tgOffset = next;
      this.persist();
    }
    if (messages.length === 0) return;
    const now = Date.now();
    const owner: TgMessage[] = [];
    const bySub = new Map<string, TgMessage[]>();
    for (const m of messages) {
      if (await this.handleCommand(m, now)) continue;
      if (m.chatId === this.inbox.chatId) {
        const answer = (await this.positions?.handle(m.text, m.messageId, m.date * 1000)) ?? null;
        if (answer === null) owner.push(m);
        else await this.inbox.reply(m.messageId, answer).catch((err: Error) => console.error("[fadewatch] could not answer a position message:", err.message));
      }
      else if (this.subscribers?.has(m.chatId)) bySub.set(m.chatId, [...(bySub.get(m.chatId) ?? []), m]);
      else if (this.subscribers !== null) {
        // Someone who hasn't subscribed (or has stopped): nothing is stored, just say how.
        await this.inbox.sendTo(m.chatId, "Send /start to get the fade alerts by direct message, or /help to see what's kept.", m.messageId).catch(() => undefined);
      }
    }
    for (const [chatId, ms] of bySub) await this.handleSubscriberReplies(chatId, ms);
    if (owner.length === 0) return;
    const actions = handleReplies(owner, this.journal.readAll(), this.outcomes.readAll(), this.inbox.chatId);
    for (const a of actions) {
      if (a.outcome !== undefined) {
        this.outcomes.append(a.outcome);
        console.log(`[fadewatch] reply logged: ${a.outcome.symbol} @${hhmm(a.outcome.barClose + 1)} UTC → ${a.outcome.outcome}`);
      }
      try {
        await this.inbox.reply(a.replyTo, a.text);
      } catch (err) {
        console.error("[fadewatch] could not answer a reply:", (err as Error).message);
      }
    }
  }

  /**
   * Sleep until `t`, reading Telegram replies while waiting when an inbox is
   * set, and checking open calls for a sandwich about once a minute.
   */
  private async waitUntil(t: number): Promise<void> {
    while (this.running && Date.now() < t) {
      await this.maybeCheckSandwiches();
      // Never wait past the next sandwich check (or `t`).
      const until = Math.min(t, Math.max(this.nextSandwichCheck, Date.now() + 1000));
      const leftSec = (until - Date.now()) / 1000;
      if (this.inbox === null || leftSec < 3) {
        await sleep(until - Date.now(), () => this.running);
        continue;
      }
      try {
        await this.checkReplies(Math.min(25, leftSec - 2));
      } catch (err) {
        // The inbox already retried transient failures. If those still failed,
        // try again shortly; a permanent one (e.g. 409, a webhook is set on the
        // bot) gets a long back-off rather than flooding the log.
        const transient = err instanceof TelegramError && err.transient;
        console.error(
          `[fadewatch] reading replies failed${transient ? " (will retry in 10s)" : ""}:`,
          (err as Error).message
        );
        await sleep(Math.min(transient ? 10_000 : 60_000, until - Date.now()), () => this.running);
      }
    }
  }

  private get barMs(): number {
    return intervalMs(this.cfg.interval);
  }

  /**
   * One evaluation. Returns false when the exchange has not printed the bar
   * that just closed yet, so the loop can retry in a few seconds.
   */
  async tick(now: number): Promise<boolean> {
    const limit = this.cfg.params.windowBars + 4;
    const nearLow = this.cfg.nearLow !== undefined && this.cfg.nearLow.mode !== "off" ? this.cfg.nearLow : null;
    // The near-low check needs a full 24h of the target's bars.
    const targetLimit = nearLow === null ? limit : Math.max(limit, nearLow.band.lookbackBars + 4);
    const [lead, ...targets] = await Promise.all([
      this.fetch(this.cfg.lead, this.cfg.interval, limit),
      ...this.cfg.targets.map((s) => this.fetch(s, this.cfg.interval, targetLimit)),
    ]);
    const expectedClose = Math.floor(now / this.barMs) * this.barMs - 1;
    const fresh = (cs: readonly Candle[]): boolean => cs.some((c) => c.closeTime === expectedClose);
    if (!fresh(lead!) || !targets.every(fresh)) return false;
    // Peeper 1.02: fetched alongside, awaited only when journaling, and never
    // allowed to fail or delay the alert itself.
    const confirm = this.cfg.confirm;
    const confirmCandles: Promise<Candle[] | null> =
      confirm === null ? Promise.resolve(null) : this.fetch(confirm.symbol, this.cfg.interval, limit).catch(() => null);

    const holdMs = this.cfg.params.holdBars * this.barMs;
    let reading: StageReading;
    try {
      reading = await this.updateStage(now);
    } catch (err) {
      console.error("[fadewatch] reading the record failed:", (err as Error).message);
      reading = { stage: this.state.stage ?? "skeptical", rate: null, settled: 0, wins: 0 };
    }
    for (let k = 0; k < this.cfg.targets.length; k++) {
      const symbol = this.cfg.targets[k]!;
      const candles = targets[k]!;
      const sig = evaluateFadeSignal(lead!, candles, this.cfg.params, now);
      if (sig === null) {
        console.log(`[fadewatch] ${symbol}: no setup at the ${hhmm(expectedClose + 1)} UTC close (checked +${Math.round((now - expectedClose) / 1000)}s)`);
        continue;
      }
      if ((this.state.handled[symbol] ?? 0) >= sig.barClose) continue; // already dealt with this bar
      this.state.handled[symbol] = sig.barClose;
      // One position at a time, exactly as the backtest counts them.
      if (sig.barClose < (this.state.openUntil[symbol] ?? 0)) {
        console.log(`[fadewatch] ${symbol}: setup again, but the last call is still open — not re-alerting`);
        continue;
      }
      const lateSec = Math.max(0, Math.round((now - sig.barClose) / 1000));
      if (lateSec > this.cfg.maxLateSec) {
        console.log(`[fadewatch] ${symbol}: setup found ${lateSec}s after the close — too late to be the tested trade, skipped`);
        continue;
      }
      // Set before the near-low check: the backtest counts one position at a
      // time across ALL fade calls, then splits them by band.
      this.state.openUntil[symbol] = sig.barClose + holdMs;
      const band = nearLow === null ? undefined : bandReading(candles, sig.barClose, nearLow.band);
      const atLow = band === undefined ? null : isNearLowCall({ bet: sig.bet, band });
      if (nearLow !== null) {
        const where = band === null || band === undefined ? "24h band unknown" : `${(band.pos * 100).toFixed(0)}% up the 24h range${band.lowRetested ? ", low retested" : ""}`;
        console.log(`[fadewatch] ${symbol}: ${where} → ${atLow === true ? "near the low" : "not the near-low setup"}`);
      }
      const alertPrice = candles[candles.length - 1]?.close ?? sig.signalClose;
      const holdMin = Math.round(holdMs / 60_000);
      if (nearLow !== null && nearLow.mode === "only" && atLow !== true) {
        // Not sent, but logged like a shadow call so --report can show what skipping cost.
        this.shadowJournal?.append({
          ts: now, symbol, lead: this.cfg.lead, bet: sig.bet, barClose: sig.barClose, lateSec, signalClose: sig.signalClose,
          alertPrice, settleAt: now + holdMs, holdMin, leadPct: sig.leadPct, ownPct: sig.ownPct, rule: SKIPPED_NOT_NEAR_LOW,
          ...(band === undefined ? {} : { band }),
        });
        console.log(`[fadewatch] ${symbol}: setup not sent — only near-low calls are sent (logged)`);
        continue;
      }
      const winMin = Math.round((this.cfg.params.windowBars * this.barMs) / 60_000);
      const bt = this.cfg.backtest[symbol];
      const tag = (x: string): string => x.replace(/USDT$/, "");
      const journalAll = this.journal === null ? [] : this.journal.readAll();
      const recentLine = this.journal === null ? null : recentCallsLine(journalAll, symbol, sig.bet, alertPrice, now);
      // Only calls that were actually sent: skipped (logged-only) setups are reviewed too.
      const sentKeys = new Set(journalAll.filter((c) => c.rule === undefined).map((c) => callKey(c)));
      const lossFrom = this.cfg.lossFrom ?? null;
      const lossLine =
        this.reviews === null || lossFrom === null
          ? null
          : losingCallsLine(this.reviews.readAll().filter((r) => sentKeys.has(callKey(r))), symbol, sig.bet, lossFrom, alertPrice);
      const what = sig.bet === "UP" ? "drops" : "pumps";
      const did = sig.bet === "UP" ? "bounced" : "pulled back";
      const nyOpen = this.cfg.nyOpenCaution && inNyOpenWindow(now);
      const atTop = nearLow !== null && isTopOfRange(band);
      // Quiet: two lines — what to do, and why it's worth it.
      const brief = (): string => {
        // Quote the plain setup's tested rate: the near-low figure is unproven.
        const rate = bt;
        return (
          `Enter now · settles ~${hhmm(now + holdMs)} UTC (sent ${lateSec}s after the close).\n` +
          `${tag(this.cfg.lead)} ${signedPct(sig.leadPct)} and ${tag(symbol)} ${signedPct(sig.ownPct)} in ${winMin} min` +
          (atLow === true ? `, near the 24h low` : "") +
          (rate === undefined ? "." : ` — won ${(rate * 100).toFixed(0)}% in testing.`) +
          (atTop ? `\n${TOP_OF_RANGE_CAUTION}` : "") +
          (lossLine === null ? "" : `\n${lossLine}`) +
          (nyOpen ? `\n⚠️ NY open hour: weaker in testing — bet smaller.` : "")
        );
      };
      const alert: Alert = {
        symbol,
        timeframeMin: holdMin,
        direction: sig.bet,
        confidence: bt ?? 0,
        entryPrice: alertPrice,
        reason: this.cfg.quiet === true ? brief() :
          `Settles ~${hhmm(now + holdMs)} UTC · sent ${lateSec}s after the 5m close — enter now or skip (5 min late has no edge).\n` +
          `Why: ${tag(this.cfg.lead)} ${signedPct(sig.leadPct)} and ${tag(symbol)} ${signedPct(sig.ownPct)} in ${winMin} min. ` +
          (bt === undefined
            ? `Joint ${what} like this tend to reverse.\n`
            : `Joint ${what} like this ${did} ${(bt * 100).toFixed(0)}% of the time in testing (${(this.cfg.breakeven * 100).toFixed(1)}% needed to profit).\n`) +
          (nearLow !== null && atLow === true ? `${nearLowLine(nearLow)}\n` : "") +
          (atTop ? `${TOP_OF_RANGE_CAUTION}\n` : "") +
          (recentLine === null ? "" : `${recentLine}\n`) +
          (lossLine === null ? "" : `${lossLine}\n`) +
          stageLine(reading, this.cfg.confidence, this.cfg.sandwich.enabled) +
          (nyOpen ? `\n${NY_OPEN_CAUTION}` : ""),
        strategy: "fade-watch",
        live: false,
        ts: now,
      };
      // Only on a rare, unusually long winning streak: a caution not to size up.
      const streakLine = streakHighlight(streakStats(this.settledResults()));
      if (streakLine !== null) alert.reason += `\n${streakLine}`;
      const receipts = await this.dispatcher.dispatch(alert);
      const telegramMessageId = receipts["telegram"]?.messageId;
      const confirmPct = confirm === null ? null : confirmMove(await confirmCandles, sig.barClose, this.cfg.params.windowBars, this.barMs);
      if (confirm !== null) console.log(`[fadewatch] ${symbol}: ${confirm.symbol} ${confirmPct === null ? "no data" : pct(confirmPct)} over the window (Peeper 1.02, recorded only)`);
      this.journal?.append({
        ts: now,
        symbol,
        lead: this.cfg.lead,
        bet: sig.bet,
        barClose: sig.barClose,
        lateSec,
        signalClose: sig.signalClose,
        alertPrice,
        settleAt: now + holdMs,
        holdMin,
        leadPct: sig.leadPct,
        ownPct: sig.ownPct,
        ...(telegramMessageId === undefined ? {} : { telegramMessageId }),
        ...(confirm === null ? {} : { confirm: { symbol: confirm.symbol, pct: confirmPct } }),
        ...(band === undefined ? {} : { band }),
      });
      // Subscribers aren't told what the lead is: drop it from the "why".
      const leadPart = `${tag(this.cfg.lead)} ${signedPct(sig.leadPct)} and `;
      const setupDid = (bt === undefined ? `This setup tends to reverse.` : `This setup ${did}`);
      const subReason = alert.reason
        .replace(leadPart, "")
        .replace(bt === undefined ? `Joint ${what} like this tend to reverse.` : `Joint ${what} like this ${did}`, setupDid);
      await this.broadcastAlert({ ...alert, reason: subReason }, callKey({ symbol, barClose: sig.barClose }), now);
    }
    // Open calls going against you: one warning each, no daily cap.
    try {
      const latest: Record<string, number> = {};
      this.cfg.targets.forEach((sym, k) => {
        const last = targets[k]![targets[k]!.length - 1];
        if (last !== undefined) latest[sym] = last.close;
      });
      await this.warnAgainst(now, latest);
    } catch (err) {
      console.error("[fadewatch] against-check failed:", (err as Error).message);
    }
    this.persist();
    // Shadow rules run after real alerts are out, and can never block them.
    try {
      await this.evaluateShadow(now, new Map(this.cfg.targets.map((s, k) => [s, targets[k]!])));
    } catch (err) {
      console.error("[fadewatch] shadow rules failed:", (err as Error).message);
    }
    // Never let a review problem get in the way of the next alert.
    try {
      await this.reviewSettled(now);
    } catch (err) {
      console.error("[fadewatch] reviewing settled calls failed:", (err as Error).message);
    }
    return true;
  }

  /**
   * Warn once under any open call whose price has moved `againstPct` or more
   * against the bet, naming the 4h / daily imbalance price is heading into and
   * where it ends — the level the move most likely stalls at, if it does.
   */
  async warnAgainst(now: number, latest: Record<string, number>): Promise<number> {
    if (this.journal === null || !(this.cfg.againstPct > 0) || this.cfg.quiet === true) return 0;
    const warned = (this.state.warned ??= {});
    // Forget warnings for calls settled more than a day ago.
    for (const [k, t] of Object.entries(warned)) if (now - t > 86_400_000) delete warned[k];
    const open = this.journal.readAll().filter((c) => c.ts <= now && now < c.settleAt && warned[callKey(c)] === undefined);
    let sent = 0;
    for (const call of open) {
      const price = latest[call.symbol];
      if (price === undefined || call.alertPrice <= 0) continue;
      const against = call.bet === "UP" ? (call.alertPrice - price) / call.alertPrice : (price - call.alertPrice) / call.alertPrice;
      if (against < this.cfg.againstPct) continue;
      warned[callKey(call)] = now;
      const heading = call.bet === "UP" ? "down" : "up";
      const ctx = this.imbalance === null ? null : await this.imbalance.context(call.symbol, now);
      const gap = ctx === null ? null : gapAgainst(ctx.states, price, heading, ctx.atr4h);
      const minsLeft = Math.max(0, Math.round((call.settleAt - now) / 60_000));
      const sym = call.symbol.replace(/USDT$/, "");
      const lines = [
        `⚠️ ${sym} ${call.bet} bet losing: ${signedPct(call.bet === "UP" ? -against : against)} ` +
          `(${fmtPrice(call.alertPrice)} → ${fmtPrice(price)}), ${minsLeft} min left.`,
      ];
      if (gap !== null) {
        const toEnd = (gap.far - price) / price;
        lines.push(
          `Next likely pause: the ${describeGap(gap)}. Fast moves often stall by its far end, ` +
            `${fmtPrice(gap.far)} (${Math.abs(toEnd * 100).toFixed(1)}% ${heading === "down" ? "below" : "above"}).`
        );
      } else if (ctx !== null) {
        lines.push(`No unfilled price gap within reach ${heading === "down" ? "below" : "above"} — no obvious place for it to pause.`);
      }
      const text = lines.join("\n");
      console.log(`[fadewatch] ${call.symbol}: call @${hhmm(call.ts)} UTC is ${(against * 100).toFixed(2)}% against — warning sent`);
      try {
        if (this.inbox !== null && call.telegramMessageId !== undefined) await this.inbox.reply(call.telegramMessageId, text);
        else
          await this.dispatcher.dispatch({
            symbol: call.symbol, timeframeMin: call.holdMin, direction: call.bet, confidence: 0, entryPrice: call.alertPrice,
            reason: text, strategy: "fade-against", live: false, ts: now, kind: "info",
          });
        sent++;
      } catch (err) {
        console.error("[fadewatch] could not send an against-warning:", (err as Error).message);
      }
      await this.followUpSubscribers(call, () => text);
    }
    return sent;
  }

  private loadState(): void {
    if (!this.cfg.statePath) return;
    try {
      const s = JSON.parse(readFileSync(this.cfg.statePath, "utf8")) as Partial<FadeState>;
      this.state = {
        openUntil: s.openUntil ?? {},
        handled: s.handled ?? {},
        ...(s.tgOffset === undefined ? {} : { tgOffset: s.tgOffset }),
        ...(s.warned === undefined ? {} : { warned: s.warned }),
        ...(s.stage === undefined ? {} : { stage: s.stage }),
        ...(s.stageSince === undefined ? {} : { stageSince: s.stageSince }),
        ...(s.sandwiched === undefined ? {} : { sandwiched: s.sandwiched }),
      };
    } catch {
      this.state = { openUntil: {}, handled: {} };
    }
  }

  private persist(): void {
    if (!this.cfg.statePath) return;
    try {
      mkdirSync(dirname(this.cfg.statePath), { recursive: true });
      writeFileSync(this.cfg.statePath, JSON.stringify(this.state, null, 2));
    } catch (err) {
      console.error("[fadewatch] could not persist state:", (err as Error).message);
    }
  }

  private banner(mode: string): void {
    const p = this.cfg.params;
    console.log(
      `[fadewatch] ${mode} · ${this.cfg.lead} ≥ ${(p.leadMovePct * 100).toFixed(2)}% + ${this.cfg.targets.join("/")} ≥ ${(p.ownMovePct * 100).toFixed(2)}% ` +
        `(${p.side}) → ${p.holdBars * (this.barMs / 60_000)}m · max late ${this.cfg.maxLateSec}s · alerts=[${this.dispatcher.channelNames.join(",")}]` +
        ` · replies=${this.inbox === null ? "off" : "on"}` +
        ` · shadow=[${this.cfg.shadowRules.map((r) => r.id).join(",")}]` +
        ` · confirm=${this.cfg.confirm?.symbol ?? "off"}` +
        ` · nearLow=${this.cfg.nearLow?.mode ?? "off"} · quiet=${this.cfg.quiet === true ? "on" : "off"}` +
        ` · stage=${this.state.stage ?? "skeptical"} · sandwich=${this.cfg.sandwich.enabled ? `${(this.cfg.sandwich.dipPct * 100).toFixed(2)}%/${this.cfg.sandwich.withinMin}m` : "off"}`
    );
  }

  /** Single evaluation, then exit — for a cron tick. Late by design: see header. */
  async runOnce(): Promise<void> {
    this.loadState();
    this.banner("one-shot");
    if (!(await this.tick(Date.now()))) console.log("[fadewatch] latest bar not printed yet — nothing evaluated");
    await this.maybeCheckSandwiches();
    try {
      await this.checkReplies(0);
    } catch (err) {
      console.error("[fadewatch] reading replies failed:", (err as Error).message);
    }
  }

  /** Wake just after every bar close until stopped (or `forMinutes` elapse). */
  async start(forMinutes?: number): Promise<void> {
    this.loadState();
    this.running = true;
    this.banner("watching");
    const deadline = forMinutes === undefined ? Infinity : Date.now() + forMinutes * 60_000;
    while (this.running && Date.now() < deadline) {
      const nextWake = (Math.floor(Date.now() / this.barMs) + 1) * this.barMs + this.cfg.wakeOffsetSec * 1000;
      await this.waitUntil(Math.min(nextWake, deadline));
      if (!this.running || Date.now() >= deadline) break;
      // The exchange can take a few seconds to print the closed bar: retry briefly.
      for (let attempt = 0; attempt < 5 && this.running; attempt++) {
        try {
          if (await this.tick(Date.now())) break;
        } catch (err) {
          console.error("[fadewatch] tick failed:", (err as Error).message);
        }
        await sleep(4000, () => this.running);
      }
    }
  }

  stop(): void {
    this.running = false;
  }
}

/**
 * The live fade setup, only when the 5m close lands on the hour, held 60m —
 * the shape of Polymarket's hourly "Bitcoin/Ethereum Up or Down" markets,
 * whose strike is the hour's open price. Breakeven there is about 51% if Up
 * can be bought near $0.505. Backtest, 540 days to 2026-11-10, OKX 5m: ETH
 * 57.3% (62.1 / 51.0 / 62.5% by period, 218 trades), BTC 55.4% (54.7 / 53.7 /
 * 58.3%, 195). Thin and found after looking, so it starts in shadow.
 */
export const POLYMARKET_HOURLY_SHADOW: ShadowRule = {
  id: "pmhour",
  label: "Polymarket hourly (on-the-hour fade, 60m)",
  lead: "COREUSDT",
  params: { windowBars: 6, holdBars: 12, leadMovePct: 0.015, ownMovePct: 0.0015, side: "dump" },
  backtest: { ETHUSDT: 0.573, BTCUSDT: 0.554 },
  alignMin: 60,
};

/**
 * 4h value-area fade, 30m. The previous complete 4h UTC range's 5m volume
 * profile (24 bins, 70% value area); the first 5m close above VAH in the
 * current range → bet DOWN, the first close below VAL → bet UP, held 30m.
 * Backtest, OKX 5m, recent 540 days / the 540 before (flat = loss):
 * BTC breakout 56.6 / 54.5%, breakdown 54.1 / 55.6%; ETH breakout 57.1 /
 * 55.0%, breakdown 56.1 / 56.1%. 23 of 24 thirds above 52.6%. About 15
 * setups a day across BTC and ETH. Tracked in shadow before it may alert.
 * In the journal, leadPct = distance from the POC and ownPct = distance past
 * the broken edge (VAH or VAL).
 */
export const VA_FADE_30M_SHADOW: ShadowRule = {
  id: "va30",
  label: "4h value-area fade (30m)",
  lead: "VA4H",
  params: { ...DEFAULT_FADE_PARAMS, holdBars: 6 },
  backtest: { BTCUSDT: 0.552, ETHUSDT: 0.561 },
  targetBars: 100,
  signal: (target, now) => {
    const v = vaBreakSignal(target, now);
    if (v === null) return null;
    const edge = v.side === "breakout" ? v.profile.vah : v.profile.val;
    return {
      barClose: v.barClose,
      bet: v.side === "breakout" ? "DOWN" : "UP",
      leadPct: v.close / v.profile.poc - 1,
      ownPct: v.close / edge - 1,
      signalClose: v.close,
    };
  },
};

/**
 * Safety net for messages to subscribers: drop any line that names the lead
 * asset (e.g. "CORE"), so a message built elsewhere can never leak it.
 */
export function hideLeadFrom(text: string, lead: string): string {
  const name = lead.replace(/(USDT|USDC|USD)$/, "");
  if (name === "") return text;
  const re = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  return text
    .split("\n")
    .filter((line) => !re.test(line))
    .join("\n");
}

/** Build the watcher config from env, with the backtested defaults. */
export function fadeWatchConfigFromEnv(opts: { lead: string; breakeven: number }): FadeWatchConfig {
  const raw = (name: string): string | undefined => {
    const v = process.env[name];
    return v && v.trim() !== "" ? v.trim() : undefined;
  };
  const num = (name: string, def: number): number => {
    const v = Number(raw(name));
    return raw(name) !== undefined && !Number.isNaN(v) ? v : def;
  };
  const interval: Interval = "5m";
  const barMin = intervalMs(interval) / 60_000;
  return {
    lead: opts.lead,
    targets: (raw("FADE_TARGETS") ?? "BTCUSDT,ETHUSDT").toUpperCase().split(",").map((s) => s.trim()).filter((s) => s.length > 0),
    interval,
    params: {
      ...DEFAULT_FADE_PARAMS,
      windowBars: Math.max(1, Math.round(num("FADE_WINDOW_MIN", 30) / barMin)),
      holdBars: Math.max(1, Math.round(num("FADE_HOLD_MIN", 30) / barMin)),
      leadMovePct: num("FADE_LEAD_MOVE_PCT", DEFAULT_FADE_PARAMS.leadMovePct * 100) / 100,
      ownMovePct: num("FADE_OWN_MOVE_PCT", DEFAULT_FADE_PARAMS.ownMovePct * 100) / 100,
    },
    maxLateSec: num("FADE_MAX_LATE_SEC", 120),
    wakeOffsetSec: num("FADE_WAKE_OFFSET_SEC", 3),
    statePath: raw("FADE_STATE_PATH") ?? "./data/fadewatch-state.json",
    journalPath: raw("FADE_JOURNAL_PATH") ?? "./data/fade-journal.jsonl",
    outcomesPath: raw("FADE_OUTCOMES_PATH") ?? "./data/fade-outcomes.jsonl",
    reviewsPath: raw("FADE_REVIEWS_PATH") ?? "./data/fade-reviews.jsonl",
    // 540 days to 2026-11-10: share of backtest trades graded a complete blowout.
    backtestBlowoutRate: { BTCUSDT: 0.051, ETHUSDT: 0.047 },
    // 540 days to 2026-11-10, OKX 5m candles, entry at the bar close.
    backtest: { BTCUSDT: 0.564, ETHUSDT: 0.573 },
    breakeven: opts.breakeven,
    autoMissAfterMin: num("FADE_AUTO_MISS_MIN", 120),
    againstPct: num("FADE_AGAINST_PCT", 0.3) / 100,
    // FADE_SHADOW=off disables the shadow rules. arb15 was dropped 2026-12-16:
    // 51.0% on 104 live setups vs 56–57% backtested, below breakeven.
    shadowRules: (raw("FADE_SHADOW") ?? "on").toLowerCase() === "off" ? [] : [POLYMARKET_HOURLY_SHADOW, VA_FADE_30M_SHADOW],
    shadowJournalPath: raw("FADE_SHADOW_PATH") ?? "./data/fade-shadow.jsonl",
    // Confident once 50 calls have settled and the last 50 win ≥ 55%; back to
    // skeptical when they fall below breakeven.
    confidence: {
      window: Math.max(10, Math.round(num("FADE_CONFIDENCE_WINDOW", 50))),
      minSettled: Math.max(10, Math.round(num("FADE_CONFIDENCE_WINDOW", 50))),
      upAt: num("FADE_CONFIDENCE_UP_PCT", 55) / 100,
      downBelow: opts.breakeven,
    },
    // The dip sandwich (a second same-way bet) is off by default: in two
    // 540-day windows the added bet never cleared its 95% floor (unproven).
    // FADE_SANDWICH=on turns it back on (logged always, sent while confident).
    sandwich: {
      enabled: (raw("FADE_SANDWICH") ?? "off").toLowerCase() === "on",
      dipPct: num("FADE_SANDWICH_DIP_PCT", 0.2) / 100,
      withinMin: num("FADE_SANDWICH_WITHIN_MIN", 15),
    },
    sandwichesPath: raw("FADE_SANDWICHES_PATH") ?? "./data/fade-sandwiches.jsonl",
    positionsPath: raw("POSITIONS_PATH") ?? "./data/positions.json",
    // FADE_NY_CAUTION=off removes the NY open caution line.
    nyOpenCaution: (raw("FADE_NY_CAUTION") ?? "on").toLowerCase() !== "off",
    // FADE_NEAR_LOW=tag (default) sends every call and marks the near-low ones,
    // =only sends near-low calls only, =off skips the check.
    nearLow: { ...NEAR_LOW_FILTER, mode: nearLowMode(raw("FADE_NEAR_LOW")) },
    // FADE_QUIET=off restores long alerts, "bet losing" warnings, review
    // replies and stage-change messages.
    quiet: (raw("FADE_QUIET") ?? "on").toLowerCase() !== "off",
    // FADE_LOSS_FROM=2026-11-20: add where losing calls settled since then. Unset/"off" = no line.
    lossFrom: (() => {
      const v = raw("FADE_LOSS_FROM");
      const t = v === undefined ? NaN : Date.parse(`${v}T00:00:00Z`);
      return Number.isFinite(t) ? t : null;
    })(),
    // Peeper 1.02. FADE_CONFIRM=off disables it.
    confirm:
      (raw("FADE_CONFIRM") ?? "on").toLowerCase() === "off"
        ? null
        : {
            ...MSTR_CONFIRM,
            symbol: (raw("FADE_CONFIRM_SYMBOL") ?? MSTR_CONFIRM.symbol).toUpperCase(),
            joinPct: num("FADE_CONFIRM_PCT", MSTR_CONFIRM.joinPct * 100) / 100,
          },
  };
}

function nearLowMode(v: string | undefined): NearLowFilter["mode"] {
  const m = (v ?? NEAR_LOW_FILTER.mode).toLowerCase();
  if (m === "off" || m === "only" || m === "tag") return m;
  console.warn(`[fadewatch] FADE_NEAR_LOW=${v} not understood (use only, tag or off) — using ${NEAR_LOW_FILTER.mode}`);
  return NEAR_LOW_FILTER.mode;
}

function sleep(ms: number, keepGoing: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const start = Date.now();
    const check = (): void => {
      const left = ms - (Date.now() - start);
      if (!keepGoing() || left <= 0) resolve();
      else setTimeout(check, Math.min(500, left));
    };
    check();
  });
}
