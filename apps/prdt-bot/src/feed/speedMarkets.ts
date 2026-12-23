// Speed Markets (Thales / Overtime) trade history on Arbitrum, read straight
// from on-chain event logs over a public JSON-RPC endpoint. No API key.
//
// Addresses come from Thales' official published deployments list
// (npm package @thales-dao/contracts, scripts/deployments.json → arbitrumOne):
//   SpeedMarketsAMM          0x02D0123a89Ae6ef27419d5EBb158d1ED4Cf24FA3 (proxy)
//   ChainedSpeedMarketsAMM   0xe92B4c614b04c239d30c31A7ea1290AdDCb8217D (proxy)
// Event signatures come from the ABIs shipped in the same package.
//
// SpeedMarketsAMM emits, per bet, MarketCreated(market, user, asset, strikeTime,
// strikePrice, direction, buyinAmount) and later MarketResolved(market, result,
// userIsWinner). Direction is the contract's enum { Up, Down }. Strike price is
// the Pyth price (8 decimals) the market was opened at; strike time is expiry.
//
// The resolved flag is kept only as a data check; analyses score outcomes from
// the exchange price feed, never from bettors' P&L.

export const ARBITRUM_RPC = "https://arb1.arbitrum.io/rpc";
export const SPEED_MARKETS_AMM = "0x02D0123a89Ae6ef27419d5EBb158d1ED4Cf24FA3";
export const CHAINED_SPEED_MARKETS_AMM = "0xe92B4c614b04c239d30c31A7ea1290AdDCb8217D";

/** keccak256("MarketCreated(address,address,bytes32,uint256,int64,uint8,uint256)") */
export const TOPIC_CREATED = "0x4fb5dd0be05638074eabb1b37a9bdf9ab8cbad8d83c7bce9298aca16de5b79c3";
/** keccak256("MarketResolved(address,uint8,bool)") */
export const TOPIC_RESOLVED = "0x738ac9ca76b7fd50246d5acdc827b2852e656ed2c287d6538e57b046f0ecf64b";

export type SpeedDirection = "UP" | "DOWN";

export interface SpeedBet {
  market: string;
  wallet: string;
  asset: string;
  /** Block time of the creating transaction (ms). */
  createdAt: number;
  /** Expiry (ms). */
  strikeTime: number;
  strikePrice: number;
  direction: SpeedDirection;
  /** Raw buy-in amount in the collateral's own base units (USDC 6 decimals, WBTC 8, OVER 18). */
  buyin: number;
  /** Collateral token; null for older markets without a collateral() getter (6-decimal USDC only). Unset = not looked up. */
  collateral?: string | null;
  block: number;
  /** On-chain resolution, if seen (data check only). */
  onchainUserWon?: boolean;
}

export interface RawLog {
  topics: string[];
  data: string;
  blockNumber: string;
}

const word = (data: string, i: number): string => data.slice(2 + i * 64, 2 + (i + 1) * 64);
const addr = (w: string): string => "0x" + w.slice(24).toLowerCase();

function int64(w: string): number {
  // int64 is sign-extended to 256 bits; the low 16 hex digits hold it.
  const v = BigInt.asIntN(64, BigInt("0x" + w.slice(48)));
  return Number(v);
}

function bytes32ToString(w: string): string {
  let s = "";
  for (let i = 0; i < 64; i += 2) {
    const c = parseInt(w.slice(i, i + 2), 16);
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s;
}

/** Decode a SpeedMarketsAMM MarketCreated log (createdAt filled in later from the block). */
export function decodeCreated(log: RawLog): Omit<SpeedBet, "createdAt"> {
  const d = log.data;
  const dir = Number(BigInt("0x" + word(d, 5)));
  return {
    market: addr(word(d, 0)),
    wallet: addr(word(d, 1)),
    asset: bytes32ToString(word(d, 2)),
    strikeTime: Number(BigInt("0x" + word(d, 3))) * 1000,
    strikePrice: int64(word(d, 4)) / 1e8,
    direction: dir === 0 ? "UP" : "DOWN",
    buyin: Number(BigInt("0x" + word(d, 6))),
    block: parseInt(log.blockNumber, 16),
  };
}

export function decodeResolved(log: RawLog): { market: string; result: number; userWon: boolean } {
  const d = log.data;
  return { market: addr(word(d, 0)), result: Number(BigInt("0x" + word(d, 1))), userWon: BigInt("0x" + word(d, 2)) !== 0n };
}

type Rpc = (method: string, params: unknown[]) => Promise<unknown>;

export function makeRpc(url = ARBITRUM_RPC): { call: Rpc; batch: (calls: { method: string; params: unknown[] }[]) => Promise<unknown[]> } {
  const post = async (body: unknown): Promise<unknown> => {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      } catch (e) {
        if (attempt >= 5) throw e;
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    }
  };
  const call: Rpc = async (method, params) => {
    const r = (await post({ jsonrpc: "2.0", id: 1, method, params })) as { result?: unknown; error?: { message: string } };
    if (r.error) throw new Error(`${method}: ${r.error.message}`);
    return r.result;
  };
  const batch = async (calls: { method: string; params: unknown[] }[]): Promise<unknown[]> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await batchOnce(calls);
      } catch (e) {
        // Public nodes rate-limit items inside a batch: back off and retry the batch.
        if (attempt >= 6) throw e;
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    }
  };
  const batchOnce = async (calls: { method: string; params: unknown[] }[]): Promise<unknown[]> => {
    const r = (await post(calls.map((c, i) => ({ jsonrpc: "2.0", id: i, ...c })))) as { id: number; result?: unknown; error?: { message: string } }[];
    if (!Array.isArray(r)) throw new Error(`batch: unexpected reply ${JSON.stringify(r).slice(0, 200)}`);
    const out = new Array<unknown>(calls.length);
    for (const x of r) {
      if (x.error) throw new Error(`batch item ${x.id}: ${x.error.message}`);
      out[x.id] = x.result;
    }
    return out;
  };
  return { call, batch };
}

/** All logs of `address` with topic0 in `topics`, block range split as the node requires. */
export async function fetchLogs(rpc: Rpc, address: string, topics: string[], from: number, to: number, span = 5_000_000, onProgress?: (b: number) => void): Promise<RawLog[]> {
  const out: RawLog[] = [];
  const go = async (a: number, z: number): Promise<void> => {
    try {
      const r = (await rpc("eth_getLogs", [{ address, topics: [topics], fromBlock: "0x" + a.toString(16), toBlock: "0x" + z.toString(16) }])) as RawLog[];
      out.push(...r);
    } catch (e) {
      if (z - a < 1000) throw e;
      const m = Math.floor((a + z) / 2);
      await go(a, m);
      await go(m + 1, z);
    }
  };
  for (let a = from; a <= to; a += span) {
    await go(a, Math.min(to, a + span - 1));
    onProgress?.(Math.min(to, a + span - 1));
  }
  return out;
}

/** Block timestamps (ms), fetched in JSON-RPC batches, a few batches at a time. */
export async function blockTimes(rpcs: ReturnType<typeof makeRpc>, blocks: number[], batchSize = 50, concurrency = 4): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  const todo = [...new Set(blocks)];
  const chunks: number[][] = [];
  for (let i = 0; i < todo.length; i += batchSize) chunks.push(todo.slice(i, i + batchSize));
  const worker = async (): Promise<void> => {
    for (let chunk = chunks.shift(); chunk !== undefined; chunk = chunks.shift()) {
      const res = (await rpcs.batch(chunk.map((b) => ({ method: "eth_getBlockByNumber", params: ["0x" + b.toString(16), false] })))) as ({ timestamp: string } | null)[];
      chunk.forEach((b, k) => {
        const r = res[k];
        if (!r) throw new Error(`block ${b}: no data`);
        out.set(b, parseInt(r.timestamp, 16) * 1000);
      });
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return out;
}

export interface SpeedCache {
  address: string;
  /** Last block scanned (inclusive). */
  toBlock: number;
  bets: SpeedBet[];
}

/** First block scanned when no cache exists. The AMM's first bet is in block 119,037,940 (2023-08-07); the 19M blocks before it hold none. */
export const DEFAULT_FROM_BLOCK = 119_000_000;

/**
 * Bring a cache of every SpeedMarketsAMM bet up to the chain head: creation logs,
 * their block times, and resolution flags. Incremental from cache.toBlock, in
 * windows of `window` blocks; `save` is called after each window so a long first
 * sync survives an interruption.
 */
export async function syncSpeedBets(
  cache: SpeedCache | null,
  log: (s: string) => void = () => {},
  save: (c: SpeedCache) => void = () => {},
  url = ARBITRUM_RPC,
  window = 20_000_000
): Promise<SpeedCache> {
  const rpcs = makeRpc(url);
  const head = parseInt((await rpcs.call("eth_blockNumber", [])) as string, 16) - 20;
  let cur: SpeedCache = cache ?? { address: SPEED_MARKETS_AMM, toBlock: DEFAULT_FROM_BLOCK - 1, bets: [] };
  const byMarket = new Map(cur.bets.map((b) => [b.market, b]));
  for (let from = cur.toBlock + 1; from <= head; from += window) {
    const to = Math.min(head, from + window - 1);
    const logs = await fetchLogs(rpcs.call, SPEED_MARKETS_AMM, [TOPIC_CREATED, TOPIC_RESOLVED], from, to);
    const created = logs.filter((l) => l.topics[0] === TOPIC_CREATED).map(decodeCreated);
    const times = await blockTimes(rpcs, created.map((c) => c.block));
    const bets = [...cur.bets];
    for (const c of created) {
      const b: SpeedBet = { ...c, createdAt: times.get(c.block)! };
      bets.push(b);
      byMarket.set(b.market, b);
    }
    for (const l of logs) {
      if (l.topics[0] !== TOPIC_RESOLVED) continue;
      const r = decodeResolved(l);
      const b = byMarket.get(r.market);
      if (b) b.onchainUserWon = r.userWon;
    }
    bets.sort((x, y) => x.createdAt - y.createdAt || x.block - y.block);
    cur = { address: SPEED_MARKETS_AMM, toBlock: to, bets };
    save(cur);
    log(`blocks to ${to}: ${created.length} new bets (${bets.length} total)`);
  }
  return cur;
}

const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
/** Native USDC on Arbitrum. */
export const USDC = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";

/** Dollar stablecoins the study keeps: native USDC, bridged USDC.e, USDT. All 6 decimals. */
export const STABLES: Record<string, string> = {
  [USDC]: "USDC",
  "0xff970a61a04b1ca14834a43f5de4533ebddb5cc8": "USDC.e",
  "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9": "USDT",
};

/** Was this bet made in USDC or USDT? Older markets (no collateral getter) settle only in USDC. Not looked up yet = false. */
export const isStableBet = (b: Pick<SpeedBet, "collateral">): boolean => b.collateral === null || (b.collateral !== undefined && b.collateral in STABLES);

/** Calldata for Multicall3.tryAggregate(false, [(market, collateral())…]). */
export function encodeCollateralCalls(markets: readonly string[]): string {
  const h = (n: number): string => n.toString(16).padStart(64, "0");
  const size = 4 * 32; // address, bytes offset, bytes length, data word
  const heads = markets.map((_, i) => h(markets.length * 32 + i * size)).join("");
  const tails = markets.map((m) => m.slice(2).toLowerCase().padStart(64, "0") + h(64) + h(4) + "d8dfeb45".padEnd(64, "0")).join("");
  return "0xbce38bd7" + h(0) + h(64) + h(markets.length) + heads + tails;
}

/** Per call: the returned address, or null where the call reverted / returned nothing. */
export function decodeCollateralResults(data: string): (string | null)[] {
  const at = (byte: number): string => data.slice(2 + byte * 2, 2 + byte * 2 + 64);
  const num = (byte: number): number => parseInt(at(byte), 16);
  const base = num(0);
  const n = num(base);
  const arr = base + 32;
  return Array.from({ length: n }, (_, i) => {
    const t = arr + num(arr + i * 32);
    const ok = num(t) === 1;
    const bytes = t + num(t + 32);
    return ok && num(bytes) === 32 ? addr(at(bytes + 32)) : null;
  });
}

/** Look up each bet's collateral token (only bets not looked up yet). */
export async function fillCollateral(bets: SpeedBet[], url = ARBITRUM_RPC, size = 400): Promise<void> {
  const rpcs = makeRpc(url);
  const todo = bets.filter((b) => b.collateral === undefined);
  for (let i = 0; i < todo.length; i += size) {
    const part = todo.slice(i, i + size);
    const r = (await rpcs.call("eth_call", [{ to: MULTICALL3, data: encodeCollateralCalls(part.map((b) => b.market)) }, "latest"])) as string;
    const got = decodeCollateralResults(r);
    if (got.length !== part.length) throw new Error(`collateral lookup: ${got.length} answers for ${part.length} markets`);
    part.forEach((b, k) => (b.collateral = got[k]!));
  }
}

/** keccak256("MarketCreated(address,address,bytes32,uint64,uint64,int64,uint8[],uint256,uint256,uint256)") on ChainedSpeedMarketsAMM */
export const TOPIC_CHAINED_CREATED = "0xd061c182aaa319a32c4cb7717e176ffddabdf9a1d7f1dc1e5d8296ffc9eead1d";

/** Count chained (multi-leg) bets, which the burst study leaves out (legs mix directions). */
export async function countChained(from: number, to: number, url = ARBITRUM_RPC): Promise<number> {
  const rpcs = makeRpc(url);
  const logs = await fetchLogs(rpcs.call, CHAINED_SPEED_MARKETS_AMM, [TOPIC_CHAINED_CREATED], from, to);
  return logs.length;
}

/**
 * Bets created since `since` (ms), for live use: extends `cache` if given, else
 * scans back from the chain head. Older bets are dropped from the result.
 */
export async function fetchRecentBets(cache: SpeedCache | null, since: number, url = ARBITRUM_RPC): Promise<SpeedCache> {
  let base = cache;
  if (base === null) {
    const rpcs = makeRpc(url);
    const head = parseInt((await rpcs.call("eth_blockNumber", [])) as string, 16) - 20;
    // Step back from the head until the block is older than `since`.
    let back = 20_000;
    for (; back < 5_000_000; back *= 2) {
      const t = (await blockTimes(rpcs, [head - back])).get(head - back)!;
      if (t <= since) break;
    }
    base = { address: SPEED_MARKETS_AMM, toBlock: head - back, bets: [] };
  }
  const c = await syncSpeedBets(base, undefined, undefined, url);
  return { ...c, bets: c.bets.filter((b) => b.createdAt >= since) };
}
