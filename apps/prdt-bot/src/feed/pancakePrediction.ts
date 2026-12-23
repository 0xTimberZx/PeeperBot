// PancakeSwap Prediction (BTCUSD market, BNB Chain): per-round totals read
// straight from the contract's public `rounds(epoch)` getter over BNB Chain's
// official public RPC. No API key.
//
// Address from PancakeSwap's own docs (docs.pancake.xyz, Prediction FAQ, "What's
// the Pancake Prediction contract address?" → BNB Chain BTCUSD). On-chain, its code
// carries the Pancake Prediction events (BetBull, BetBear, Claim, StartRound,
// LockRound, EndRound, RewardsCalculated).
//
// Why round totals and not individual bets: each bet exists only as a BetBull /
// BetBear event log, and the official RPC refuses eth_getLogs while keyless
// third-party nodes serve only the last ~10,000 blocks. Contract state is open,
// so this module reads what the contract stores per round: times, Chainlink lock
// and close prices, and the UP / DOWN pool sizes. No wallets, no bet counts.
//
// rounds(epoch) returns 14 words. Layout checked against live data (the UP and
// DOWN pools of a round equal the sums of its BetBull / BetBear logs; total =
// UP + DOWN; reward = 97% of total, the docs' 3% fee):
//   0 epoch  1 startTimestamp  2 lockTimestamp  3 closeTimestamp
//   4 lockPrice  5 closePrice (Chainlink, 8 decimals)  6 lockOracleId  7 closeOracleId
//   8 oracleCalled  9 totalAmount  10 bullAmount  11 bearAmount (BNB, 18 decimals)
//   12 rewardBaseCalAmount (= the winning pool)  13 rewardAmount

export const BSC_RPC = "https://bsc-dataseed.bnbchain.org";
export const PANCAKE_PREDICTION_BTC = "0x48781a7d35f6137a9135Bbb984AF65fd6AB25618";
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";

/** keccak256("rounds(uint256)")[0:4] */
export const SEL_ROUNDS = "0x8c65c81f";
/** keccak256("currentEpoch()")[0:4] */
export const SEL_CURRENT_EPOCH = "0x76671808";

export interface PredictionRound {
  epoch: number;
  /** ms */
  startAt: number;
  lockAt: number;
  closeAt: number;
  lockPrice: number;
  closePrice: number;
  oracleCalled: boolean;
  /** BNB */
  total: number;
  bull: number;
  bear: number;
  /** The pool the contract paid out from (BNB); 0 when the house took the pot. */
  rewardBase: number;
}

export type RoundOutcome = "UP" | "DOWN" | "HOUSE" | "VOID";

/**
 * The contract's settled result: UP if close > lock, DOWN if close < lock,
 * HOUSE on a tie (nobody wins; the pot goes to the treasury), VOID if the round
 * never got its oracle prices (cancelled; stakes refundable).
 */
export function outcome(r: PredictionRound): RoundOutcome {
  if (!r.oracleCalled || r.lockPrice === 0 || r.closePrice === 0) return "VOID";
  if (r.closePrice > r.lockPrice) return "UP";
  if (r.closePrice < r.lockPrice) return "DOWN";
  return "HOUSE";
}

const words = (hex: string): bigint[] => {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  const out: bigint[] = [];
  for (let i = 0; i + 64 <= h.length; i += 64) out.push(BigInt("0x" + h.slice(i, i + 64)));
  return out;
};

const int256 = (v: bigint): number => Number(BigInt.asIntN(256, v));
const bnb = (v: bigint): number => Number(v) / 1e18;

export function decodeRound(hex: string): PredictionRound {
  const w = words(hex);
  if (w.length < 14) throw new Error(`rounds(): expected 14 words, got ${w.length}`);
  return {
    epoch: Number(w[0]),
    startAt: Number(w[1]) * 1000,
    lockAt: Number(w[2]) * 1000,
    closeAt: Number(w[3]) * 1000,
    lockPrice: int256(w[4]!) / 1e8,
    closePrice: int256(w[5]!) / 1e8,
    oracleCalled: w[8] !== 0n,
    total: bnb(w[9]!),
    bull: bnb(w[10]!),
    bear: bnb(w[11]!),
    rewardBase: bnb(w[12]!),
  };
}

const h64 = (n: number | bigint): string => n.toString(16).padStart(64, "0");

/** Calldata for Multicall3.tryAggregate(false, [(target, rounds(e))…]). */
export function encodeRoundsCalls(target: string, epochs: readonly number[]): string {
  const item = 5 * 32; // target, bytes offset, bytes length, 2 data words (36 bytes padded)
  const heads = epochs.map((_, i) => h64(epochs.length * 32 + i * item)).join("");
  const tails = epochs
    .map((e) => target.slice(2).toLowerCase().padStart(64, "0") + h64(64) + h64(36) + (SEL_ROUNDS.slice(2) + h64(e)).padEnd(128, "0"))
    .join("");
  return "0xbce38bd7" + h64(0) + h64(64) + h64(epochs.length) + heads + tails;
}

/** tryAggregate results: each call's returned bytes (hex, no 0x), or null where it failed. */
export function decodeAggregate(data: string): (string | null)[] {
  const h = data.startsWith("0x") ? data.slice(2) : data;
  const num = (byte: number): number => Number(BigInt("0x" + h.slice(byte * 2, byte * 2 + 64)));
  const arr = num(0);
  const n = num(arr);
  const base = arr + 32;
  return Array.from({ length: n }, (_, i) => {
    const t = base + num(base + i * 32);
    const ok = num(t) === 1;
    const b = t + num(t + 32);
    const len = num(b);
    return ok ? h.slice((b + 32) * 2, (b + 32 + len) * 2) : null;
  });
}

async function post(url: string, body: unknown): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      const j = (await res.json()) as { result?: unknown; error?: { message: string } };
      if (j.error) throw new Error(j.error.message);
      return j.result;
    } catch (e) {
      if (attempt >= 6) throw e;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
}

const ethCall = (url: string, to: string, data: string): Promise<string> => post(url, { jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to, data }, "latest"] }) as Promise<string>;

export async function currentEpoch(url = BSC_RPC, contract = PANCAKE_PREDICTION_BTC): Promise<number> {
  return Number(BigInt(await ethCall(url, contract, SEL_CURRENT_EPOCH)));
}

export interface RoundsCache {
  contract: string;
  rounds: PredictionRound[];
}

/**
 * Bring a cache of every round up to the latest closed one (currentEpoch − 2:
 * the current round is open, the one before is live). Rounds already cached and
 * closed are kept; `save` is called after each chunk.
 */
export async function syncRounds(
  cache: RoundsCache | null,
  log: (s: string) => void = () => {},
  save: (c: RoundsCache) => void = () => {},
  url = BSC_RPC,
  contract = PANCAKE_PREDICTION_BTC,
  chunk = 250
): Promise<RoundsCache> {
  const last = (await currentEpoch(url, contract)) - 2;
  const have = new Map((cache?.rounds ?? []).map((r) => [r.epoch, r]));
  const todo: number[] = [];
  for (let e = 1; e <= last; e++) if (!have.has(e)) todo.push(e);
  for (let i = 0; i < todo.length; i += chunk) {
    const part = todo.slice(i, i + chunk);
    const res = decodeAggregate(await ethCall(url, MULTICALL3, encodeRoundsCalls(contract, part)));
    if (res.length !== part.length) throw new Error(`rounds: ${res.length} answers for ${part.length} epochs`);
    res.forEach((hex, k) => {
      if (hex === null) throw new Error(`rounds(${part[k]}) reverted`);
      const r = decodeRound(hex);
      if (r.startAt > 0) have.set(part[k]!, r);
    });
    const out = { contract, rounds: [...have.values()].sort((a, b) => a.epoch - b.epoch) };
    save(out);
    log(`epochs ${part[0]}–${part[part.length - 1]} (${out.rounds.length} rounds)`);
  }
  return { contract, rounds: [...have.values()].sort((a, b) => a.epoch - b.epoch) };
}
