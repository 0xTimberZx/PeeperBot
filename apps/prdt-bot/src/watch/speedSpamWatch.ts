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
import { isShort, type ScoredBet } from "../analysis/speedBursts.js";
import { DEFAULT_SPAM_PARAMS, formatSpamEvent, spamEvents, type SpamEvent, type SpamParams } from "../analysis/speedSpam.js";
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

export class SpeedSpamWatcher {
  private cache: SpeedCache | null = null;
  private readonly scored = new Map<string, boolean>();
  /** Events already alerted: side + settle time (no wallet stored). */
  private sent: string[] = [];

  constructor(
    private readonly asset: string,
    private readonly dispatcher: Pick<AlertDispatcher, "dispatch">,
    private readonly statePath: string | null,
    private readonly params: SpamParams = DEFAULT_SPAM_PARAMS,
    private readonly recent: typeof fetchRecentBets = fetchRecentBets,
    private readonly collateral: (b: SpeedBet[]) => Promise<void> = fillCollateral,
    private readonly price: SecondPrice = okxSecondPrice,
    /** Only alert on events this fresh. */
    private readonly freshMs = 15 * 60_000
  ) {
    try {
      if (statePath !== null) this.sent = (JSON.parse(readFileSync(statePath, "utf8")) as { sent: string[] }).sent;
    } catch {
      // first run
    }
  }

  /** Settled short USDC/USDT bets of the lookback, scored, and the events in them. */
  async look(now = Date.now()): Promise<{ bets: ScoredBet[]; events: SpamEvent[] }> {
    // Two windows back: the state before the current one decides what is new.
    this.cache = await this.recent(this.cache, now - 2 * this.params.windowMs - 15 * 60_000);
    const mine = this.cache.bets.filter((b) => b.asset === this.asset && isShort({ ...b, wallet: 0 }));
    await this.collateral(mine);
    const keys = new Map<string, number>();
    const bets: ScoredBet[] = [];
    for (const b of mine.filter(isStableBet)) {
      let lost: boolean | null = b.onchainUserWon !== undefined ? !b.onchainUserWon : this.scored.get(b.market) ?? null;
      if (lost === null) lost = await liveLost(b, now, this.price);
      if (lost !== null) this.scored.set(b.market, lost);
      const wallet = keys.get(b.wallet) ?? keys.set(b.wallet, keys.size).get(b.wallet)!;
      bets.push({ createdAt: b.createdAt, strikeTime: b.strikeTime, strikePrice: b.strikePrice, direction: b.direction, wallet, lost: b.strikeTime <= now ? lost : null });
    }
    return { bets, events: spamEvents(bets, this.params) };
  }

  /** One poll. Returns the events alerted. */
  async scan(now = Date.now()): Promise<SpamEvent[]> {
    const { events } = await this.look(now);
    const fresh = events.filter((e) => now - e.time <= this.freshMs && !this.sent.includes(`${e.side}:${e.time}`));
    for (const e of fresh) {
      await this.dispatcher.dispatch({
        symbol: `${this.asset}USDT`, timeframeMin: 0, direction: "NONE", confidence: 0, entryPrice: 0,
        reason: formatSpamEvent(this.asset, e, this.params), strategy: "speed-spam", live: false, ts: now, kind: "info",
      });
      this.sent = [...this.sent, `${e.side}:${e.time}`].slice(-200);
    }
    if (fresh.length > 0 && this.statePath !== null) {
      mkdirSync(dirname(this.statePath), { recursive: true });
      writeFileSync(this.statePath, JSON.stringify({ sent: this.sent }));
    }
    return fresh;
  }
}
