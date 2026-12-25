// Live tracker for the pattern in analysis/speedSpam.ts: polls Speed Markets
// bets on Arbitrum and alerts when one wallet is spamming a side and mostly
// losing. Read-only: it never trades and never names a wallet.
//
// Results land on-chain late (median ~6 min after expiry, sometimes hours), so
// a bet without an on-chain result is scored from OKX 1-second prices: the
// move from 2s before the bet to its expiry. Comparing OKX with itself cancels
// the BTC/USDT-vs-USD offset; that matched the contract on ~97% of recent bets.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { AlertDispatcher } from "../alerts.js";
import { fetchHistory, type Candle } from "../feed/binance.js";
import { isShort, type ScoredBet } from "../analysis/speedBursts.js";
import {
  DEFAULT_FOLLOW_PARAMS, DEFAULT_SPAM_PARAMS, followSteps, formatFollow, formatSpamEvent, runningLosers, spamEvents,
  type FollowParams, type FollowStage, type LiveBet, type SpamEvent, type SpamParams,
} from "../analysis/speedSpam.js";
import { formatPaper, paperBets, settlePaper, weekOf, type PaperBet } from "../analysis/speedPaper.js";
import { fetchRecentBets, fillCollateral, isStableBet, type SpeedBet, type SpeedCache } from "../feed/speedMarkets.js";

/** Price at the start of second t (ms) or null if unavailable. */
export type SecondPrice = (asset: string, t: number) => Promise<number | null>;

export const okxSecondPrice: SecondPrice = async (asset, t) => {
  const sec = Math.floor(t / 1000) * 1000;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`https://www.okx.com/api/v5/market/history-candles?instId=${asset}-USDT&bar=1s&after=${sec + 1000}&limit=5`);
    const j = (await res.json()) as { code: string; data: string[][] };
    if (j.code === "0") {
      const c = j.data.find((r) => Number(r[0]) <= sec);
      return c !== undefined && sec - Number(c[0]) <= 4000 ? Number(c[1]) : null;
    }
    await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
  }
  return null;
};

/** Did the bettor lose? On-chain result if it is in, else the price move. null = can't tell yet. */
export async function liveLost(b: SpeedBet, now: number, price: SecondPrice): Promise<boolean | null> {
  if (b.onchainUserWon !== undefined) return !b.onchainUserWon;
  if (b.strikeTime + 3000 > now) return null;
  const [from, to] = [await price(b.asset, b.createdAt - 2000), await price(b.asset, b.strikeTime)];
  if (from === null || to === null) return null;
  return b.direction === "UP" ? to <= from : to >= from;
}

/** An alert being followed. No wallet in it, so it can be written to disk. */
interface Follow {
  side: SpamEvent["side"];
  time: number;
  since: number;
  told: FollowStage[];
}

/** 1m bars from `from` to now. */
export type MinuteBars = (asset: string, from: number, now: number) => Promise<Candle[]>;

const minuteBars: MinuteBars = async (asset, from, now) =>
  (await fetchHistory({ symbol: `${asset}USDT`, interval: "1m", count: Math.ceil((now - from) / 60_000) + 2, endTime: now })).filter((c) => c.openTime + 60_000 <= now);

export class SpeedSpamWatcher {
  private follows: Follow[] = [];
  private cache: SpeedCache | null = null;
  private readonly scored = new Map<string, boolean>();
  /** OKX price when each bet was placed, for judging bets still running. */
  private readonly entryPx = new Map<string, number>();
  /** Wallet → anonymous key, and when each key+side last alerted. In memory only, never written out. */
  private readonly keys = new Map<string, number>();
  private readonly alertedAt = new Map<string, number>();
  /** Events already alerted: side + settle time (no wallet stored). */
  private sent: string[] = [];
  /** Dry-run bot: paper bets on every alert (sides and times only, no wallets). */
  private paper: PaperBet[] = [];
  private paperWeek = 0;

  constructor(
    private readonly asset: string,
    private readonly dispatcher: Pick<AlertDispatcher, "dispatch">,
    private readonly statePath: string | null,
    private readonly params: SpamParams = DEFAULT_SPAM_PARAMS,
    private readonly recent: typeof fetchRecentBets = fetchRecentBets,
    private readonly collateral: (b: SpeedBet[]) => Promise<void> = fillCollateral,
    private readonly price: SecondPrice = okxSecondPrice,
    /** Only alert on events this fresh. */
    private readonly freshMs = 15 * 60_000,
    private readonly bars: MinuteBars = minuteBars,
    private readonly follow: FollowParams = DEFAULT_FOLLOW_PARAMS
  ) {
    try {
      if (statePath !== null) {
        const st = JSON.parse(readFileSync(statePath, "utf8")) as { sent?: string[]; follows?: Follow[]; paper?: PaperBet[]; paperWeek?: number };
        this.sent = st.sent ?? [];
        this.follows = st.follows ?? [];
        this.paper = st.paper ?? [];
        this.paperWeek = st.paperWeek ?? 0;
      }
    } catch {
      // first run
    }
  }

  /** Settled short USDC/USDT bets of the lookback, scored, and the events in them. */
  async look(now = Date.now()): Promise<{ bets: ScoredBet[]; events: SpamEvent[]; running: SpamEvent[] }> {
    // Two windows back: the state before the current one decides what is new.
    this.cache = await this.recent(this.cache, now - 2 * this.params.windowMs - 15 * 60_000);
    const mine = this.cache.bets.filter((b) => b.asset === this.asset && isShort({ ...b, wallet: 0 }));
    await this.collateral(mine);
    const bets: ScoredBet[] = [];
    for (const b of mine.filter(isStableBet)) {
      let lost: boolean | null = b.onchainUserWon !== undefined ? !b.onchainUserWon : this.scored.get(b.market) ?? null;
      if (lost === null) lost = await liveLost(b, now, this.price);
      if (lost !== null) this.scored.set(b.market, lost);
      const wallet = this.keys.get(b.wallet) ?? this.keys.set(b.wallet, this.keys.size).get(b.wallet)!;
      bets.push({ createdAt: b.createdAt, strikeTime: b.strikeTime, strikePrice: b.strikePrice, direction: b.direction, wallet, lost: b.strikeTime <= now ? lost : null });
    }
    // Bets still running: ahead or behind by the live price (OKX now vs OKX when placed).
    const live: LiveBet[] = [];
    const open = mine.filter((b) => isStableBet(b) && b.strikeTime > now && b.createdAt <= now);
    const pxNow = open.length > 0 ? await this.price(this.asset, now - 3000).catch(() => null) : null;
    for (const b of mine.filter(isStableBet)) {
      const wallet = this.keys.get(b.wallet)!;
      let state: LiveBet["state"] = "unknown";
      if (b.strikeTime <= now) {
        const l = this.scored.get(b.market);
        state = l === undefined ? "unknown" : l ? "lost" : "won";
      } else if (b.createdAt <= now && pxNow !== null) {
        let from = this.entryPx.get(b.market);
        if (from === undefined) {
          const px = await this.price(b.asset, b.createdAt - 2000).catch(() => null);
          if (px !== null) this.entryPx.set(b.market, (from = px));
        }
        if (from !== undefined) state = (b.direction === "UP" ? pxNow > from : pxNow < from) ? "winning" : "losing";
      }
      live.push({ wallet, direction: b.direction, createdAt: b.createdAt, strikeTime: b.strikeTime, state });
    }
    return { bets, events: spamEvents(bets, this.params), running: runningLosers(live, now, this.params) };
  }

  /** One poll. Returns the events alerted. */
  async scan(now = Date.now()): Promise<SpamEvent[]> {
    const { events, running } = await this.look(now);
    // A late on-chain result can shift an event's time; one alert per wallet and side per window regardless,
    // whether it was caught while running ("losing right now") or once settled.
    const fresh = [...running, ...events].filter(
      (e) =>
        now - e.time <= this.freshMs &&
        !this.sent.includes(`${e.side}:${e.time}`) &&
        now - (this.alertedAt.get(`${e.wallet}:${e.side}`) ?? -Infinity) >= this.params.windowMs
    );
    const alerted: SpamEvent[] = [];
    for (const e of fresh) {
      if (now - (this.alertedAt.get(`${e.wallet}:${e.side}`) ?? -Infinity) < this.params.windowMs) continue; // both kinds in one poll
      alerted.push(e);
      await this.send(formatSpamEvent(this.asset, e, this.params), now);
      this.alertedAt.set(`${e.wallet}:${e.side}`, now);
      this.sent = [...this.sent, `${e.side}:${e.time}`].slice(-200);
      // Dry run: paper-trade it now, at the price as the alert goes out.
      const entry = await this.price(this.asset, now - 2000).catch(() => null);
      if (entry !== null) this.paper = [...this.paper, ...paperBets({ asset: this.asset, side: e.side, trigger: e.running !== undefined ? "running" : "settled", at: now, entry })].slice(-4000);
      // One follow-up per side at a time, so two traders in the same move don't double the messages.
      if (!this.follows.some((f) => f.side === e.side)) this.follows.push({ side: e.side, time: e.time, since: e.since, told: [] });
    }
    if (alerted.length > 0) this.save();
    await this.followUp(now);
    await this.settlePaper(now);
    return alerted;
  }

  /** Tell each new step of the moves being followed; drop the finished ones. */
  private async followUp(now: number): Promise<void> {
    for (const f of [...this.follows]) {
      const steps = followSteps(f, await this.bars(this.asset, f.since - 60_000, now), this.follow);
      const news = steps.filter((x) => !f.told.includes(x.stage));
      for (const x of news) f.told.push(x.stage);
      const last = steps[steps.length - 1];
      const over = last?.stage === "returned" || last?.stage === "ended" || now > f.time + this.follow.periodMs + 5 * 60_000;
      if (over) this.follows = this.follows.filter((x) => x !== f);
      if (news.length > 0 || over) this.save();
      // After a gap several steps can be new at once: only the latest still matters.
      if (news.length > 0) await this.send(formatFollow(this.asset, f.side, news[news.length - 1]!), now);
    }
  }

  /** Paper bets so far (for the record and tests). */
  get paperBook(): readonly PaperBet[] {
    return this.paper;
  }

  /** Settle due paper bets on the OKX price at expiry; send the record once a week (Sunday from 18:00 UTC). */
  private async settlePaper(now: number): Promise<void> {
    let changed = false;
    const next: PaperBet[] = [];
    for (const b of this.paper) {
      if (b.won === undefined && b.expiry + 3000 <= now) {
        const exit = await this.price(b.asset, b.expiry).catch(() => null);
        if (exit !== null) {
          next.push(settlePaper(b, exit));
          changed = true;
          continue;
        }
        // No price hours later: drop it rather than guess.
        if (now - b.expiry > 6 * 3600_000) {
          changed = true;
          continue;
        }
      }
      next.push(b);
    }
    this.paper = next;
    const d = new Date(now);
    if (this.paper.length > 0 && d.getUTCDay() === 0 && d.getUTCHours() >= 18 && this.paperWeek !== weekOf(now)) {
      this.paperWeek = weekOf(now);
      changed = true;
      await this.send(formatPaper(this.asset, this.paper), now);
    }
    if (changed) this.save();
  }

  paperRecord(): string {
    return formatPaper(this.asset, this.paper);
  }

  private async send(reason: string, ts: number): Promise<void> {
    await this.dispatcher.dispatch({ symbol: `${this.asset}USDT`, timeframeMin: 0, direction: "NONE", confidence: 0, entryPrice: 0, reason, strategy: "speed-spam", live: false, ts, kind: "info" });
  }

  private save(): void {
    if (this.statePath === null) return;
    mkdirSync(dirname(this.statePath), { recursive: true });
    writeFileSync(this.statePath, JSON.stringify({ sent: this.sent, follows: this.follows, paper: this.paper, paperWeek: this.paperWeek }));
  }
}
