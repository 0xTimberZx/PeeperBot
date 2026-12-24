// POC check: fixed-width volume-by-price profiles, a POC before/after split, and
// a receipt-log classifier. Pure helpers for scripts/poc-check.ts, which tests
// whether a small binary bet could have made the exchange volume POC.
//
// Volume of a bar is spread evenly over its [low, high] range (a flat bar puts
// it all in one bin). Bins are `width` dollars wide, aligned to multiples of
// `width` (bin k covers [k*width, (k+1)*width)).

import type { Candle } from "../feed/binance.js";

type Bar = Pick<Candle, "openTime" | "high" | "low" | "volume">;

/** Volume per bin index (bin k covers [k*width, (k+1)*width)). */
export function fixedProfile(bars: readonly Bar[], width: number): Map<number, number> {
  const out = new Map<number, number>();
  for (const b of bars) {
    if (!(b.volume > 0)) continue;
    const lo = Math.min(b.low, b.high);
    const hi = Math.max(b.low, b.high);
    const k0 = Math.floor(lo / width);
    const k1 = Math.floor(hi / width);
    if (k0 === k1 || !(hi > lo)) {
      out.set(k0, (out.get(k0) ?? 0) + b.volume);
      continue;
    }
    for (let k = k0; k <= k1; k++) {
      const overlap = Math.min(hi, (k + 1) * width) - Math.max(lo, k * width);
      if (overlap > 0) out.set(k, (out.get(k) ?? 0) + (b.volume * overlap) / (hi - lo));
    }
  }
  return out;
}

export interface Poc {
  bin: number;
  /** Bin midpoint, dollars. */
  price: number;
  lo: number;
  hi: number;
  volume: number;
  total: number;
}

/** Highest-volume bin; ties go to the lower bin. Null when there is no volume. */
export function poc(profile: Map<number, number>, width: number): Poc | null {
  let best: number | null = null;
  let total = 0;
  for (const [k, v] of profile) {
    total += v;
    if (best === null || v > profile.get(best)! || (v === profile.get(best)! && k < best)) best = k;
  }
  if (best === null || total <= 0) return null;
  return { bin: best, price: (best + 0.5) * width, lo: best * width, hi: (best + 1) * width, volume: profile.get(best)!, total };
}

/** Volume in one bin from bars opening before `cut` vs at/after it. */
export function binSplit(bars: readonly Bar[], width: number, bin: number, cut: number): { before: number; after: number } {
  const before = fixedProfile(bars.filter((b) => b.openTime < cut), width).get(bin) ?? 0;
  const after = fixedProfile(bars.filter((b) => b.openTime >= cut), width).get(bin) ?? 0;
  return { before, after };
}

export function median(xs: readonly number[]): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Share of xs that is <= x (0..1). */
export function shareAtOrBelow(xs: readonly number[], x: number): number {
  if (xs.length === 0) return NaN;
  return xs.filter((v) => v <= x).length / xs.length;
}

export function quantile(xs: readonly number[], q: number): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.floor(q * (s.length - 1))));
  return s[i]!;
}

/** Deterministic PRNG (mulberry32) so the base-rate sample is reproducible. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Distance from entry to the POC of the `lookback` bars before index `i`
 * (bars[i].open is the entry). Null if the lookback window is incomplete
 * (missing bars) or empty.
 */
export function entryPocDistance(bars: readonly Candle[], i: number, lookback: number, width: number, step: number): number | null {
  if (i < lookback) return null;
  const win = bars.slice(i - lookback, i);
  if (bars[i]!.openTime - win[0]!.openTime !== lookback * step) return null; // gap in data
  const p = poc(fixedProfile(win, width), width);
  if (p === null) return null;
  return Math.abs(bars[i]!.open - p.price);
}

// --- receipt log classification ---

export const KNOWN_TOPICS: Record<string, string> = {
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef": "ERC20 Transfer(from,to,value)",
  "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925": "ERC20 Approval(owner,spender,value)",
  "0x4fb5dd0be05638074eabb1b37a9bdf9ab8cbad8d83c7bce9298aca16de5b79c3": "SpeedMarketsAMM MarketCreated",
  "0x738ac9ca76b7fd50246d5acdc827b2852e656ed2c287d6538e57b046f0ecf64b": "SpeedMarketsAMM MarketResolved",
  "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65": "WETH Withdrawal",
  "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c": "WETH Deposit",
  "0x7f26b83ff96e1f2b6a682f133852f6798a09c465da95921460cefb3847402498": "Initialized(uint8) (proxy init)",
  "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67": "UniswapV3/Algebra Swap",
  "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822": "UniswapV2 Swap",
  "0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1": "UniswapV2 Sync",
  "0x19b47279256b2a23a1665c810c8d55a1758940ee09377d4f8d26497a3577dc83": "PancakeV3 Swap",
  "0x8b3e96f2b889fa771c53c981b40daf005f63f637f1869f707052d15a3dd97140": "Curve TokenExchange",
  "0x2170c741c41531aec20e7c107c24eecfdd15e69c9bb0a8dd37b1840b9e0b207b": "Balancer Vault Swap",
  "0x087f22af9b429eb1558f395356b51eef6c92b05dde10c8790d83f15b7e8d2d78": "V3-style Swap (+fee) e.g. some forks",
  "0xcdbb3606a8844e31da62a3d26550f61be1e020b98631f8163496c703a063053f": "V3-style Swap (sender,recipient,origin) fork",
};

/** Topic0s that mean a trade printed on a DEX pool. */
export const SWAP_TOPICS = new Set([
  "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67",
  "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822",
  "0x19b47279256b2a23a1665c810c8d55a1758940ee09377d4f8d26497a3577dc83",
  "0x8b3e96f2b889fa771c53c981b40daf005f63f637f1869f707052d15a3dd97140",
  "0x2170c741c41531aec20e7c107c24eecfdd15e69c9bb0a8dd37b1840b9e0b207b",
  "0x087f22af9b429eb1558f395356b51eef6c92b05dde10c8790d83f15b7e8d2d78",
  "0xcdbb3606a8844e31da62a3d26550f61be1e020b98631f8163496c703a063053f",
]);

export interface ReceiptLog {
  address: string;
  topics: string[];
  data: string;
  logIndex?: string;
}

export interface ClassifiedLog {
  index: number;
  contract: string;
  event: string;
  isSwap: boolean;
  /** For ERC20 Transfer: from, to, raw amount. */
  transfer?: { from: string; to: string; amount: bigint };
}

export function classifyLog(log: ReceiptLog, index: number): ClassifiedLog {
  const t0 = (log.topics[0] ?? "").toLowerCase();
  const name = KNOWN_TOPICS[t0];
  const event = name ?? `unknown topic0 ${t0 || "(anonymous)"}`;
  const out: ClassifiedLog = { index, contract: log.address.toLowerCase(), event, isSwap: SWAP_TOPICS.has(t0) };
  if (t0 === "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef" && log.topics.length === 3) {
    out.transfer = {
      from: "0x" + log.topics[1]!.slice(26).toLowerCase(),
      to: "0x" + log.topics[2]!.slice(26).toLowerCase(),
      amount: BigInt(log.data === "0x" ? 0 : log.data),
    };
  }
  return out;
}
