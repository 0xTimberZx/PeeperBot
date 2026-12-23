// PancakeSwap Prediction rounds → the losing-burst study in speedBursts.ts.
//
// The burst analysis takes scored bets from any venue. Speed Markets supplies
// one entry per wallet bet; PancakeSwap's contract state only holds per-round
// pool totals, so here each round contributes at most two entries:
//
//   entry       one per side with money in the round's pool: the UP pool and/or
//               the DOWN pool (all bettors of that side together)
//   time        placed at the round's lock (the last moment to bet; individual
//               bet times are not stored) and settling at its close, 5 min later.
//               Every round is ≤ 15 min, so every entry counts as "short"
//   lost        from the contract's own settled prices (Chainlink lock vs close):
//               UP lost unless close > lock, DOWN lost unless close < lock; a tie
//               loses both (the house takes the pot); cancelled rounds are left out
//   wallet      none: a single anonymous key, so only the all-wallets mode runs
//
// So "N losing bets within W" reads "N rounds within W where the money on that
// side lost", and a burst ends after 15 minutes with no money on that side.

import type { ScoredBet } from "./speedBursts.js";
import { outcome, type PredictionRound } from "../feed/pancakePrediction.js";

/** Wallet key used for every pool entry (no per-wallet data). */
export const POOL_WALLET = 0;

export function roundsToBets(rounds: readonly PredictionRound[]): ScoredBet[] {
  const out: ScoredBet[] = [];
  for (const r of rounds) {
    const o = outcome(r);
    if (o === "VOID") continue;
    for (const side of ["UP", "DOWN"] as const) {
      const pool = side === "UP" ? r.bull : r.bear;
      if (!(pool > 0)) continue;
      out.push({ createdAt: r.lockAt, strikeTime: r.closeAt, strikePrice: r.lockPrice, direction: side, wallet: POOL_WALLET, lost: o !== side });
    }
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

export interface RoundSummary {
  rounds: number;
  funded: number;
  void: number;
  house: number;
  /** Funded, settled rounds where the paid-out pool matches the price outcome's side. */
  payoutAgrees: number;
  /** Funded, settled rounds with a paid-out pool to check against. */
  payoutChecked: number;
  upPools: number;
  downPools: number;
  lostPools: number;
  /** Pot (BNB) quantiles over funded rounds. */
  potMedian: number;
  pot95: number;
  potMax: number;
}

export function summarizeRounds(rounds: readonly PredictionRound[]): RoundSummary {
  const funded = rounds.filter((r) => r.total > 0);
  let agrees = 0;
  let checked = 0;
  for (const r of funded) {
    const o = outcome(r);
    if ((o !== "UP" && o !== "DOWN") || r.rewardBase <= 0) continue;
    checked++;
    const paid = o === "UP" ? r.bull : r.bear;
    if (Math.abs(paid - r.rewardBase) <= 1e-12 * Math.max(1, paid)) agrees++;
  }
  const bets = roundsToBets(rounds);
  const pots = funded.map((r) => r.total).sort((a, b) => a - b);
  const q = (f: number): number => (pots.length === 0 ? 0 : pots[Math.floor((pots.length - 1) * f)]!);
  return {
    rounds: rounds.length,
    funded: funded.length,
    void: rounds.filter((r) => outcome(r) === "VOID").length,
    house: rounds.filter((r) => outcome(r) === "HOUSE").length,
    payoutAgrees: agrees,
    payoutChecked: checked,
    upPools: bets.filter((b) => b.direction === "UP").length,
    downPools: bets.filter((b) => b.direction === "DOWN").length,
    lostPools: bets.filter((b) => b.lost).length,
    potMedian: q(0.5),
    pot95: q(0.95),
    potMax: q(1),
  };
}
