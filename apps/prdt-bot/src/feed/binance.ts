// Price feed. PRDT Classic and Pro settle rounds against Binance's spot price
// feed, so Binance klines model the exact numbers PRDT uses for win/loss and
// are the preferred source. But Binance.com geo-blocks some regions/cloud IPs
// with HTTP 451 (GitHub Codespaces, many CI runners), so this module is
// MULTI-SOURCE with automatic fallback: it tries Binance, then OKX, then Bybit,
// normalizing every exchange's kline shape to the same `Candle`. KuCoin and Gate.io
// are also available (used first by the imbalance watcher: few, large pages). For a 30-min
// BTC round the direction (entry vs expiry) agrees across venues to the cent —
// arbitrage keeps majors within pennies — so a fallback source is a faithful
// stand-in for backtesting and signalling when Binance is unreachable.
//
// Configure with FEED_SOURCE (primary) and FEED_FALLBACKS (comma list). It also
// loads candles from a local JSON fixture for offline/repeatable backtests and
// for tests (which must never hit the network).

export interface Candle {
  /** Open time, ms since epoch (UTC). */
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Close time, ms since epoch (UTC). */
  closeTime: number;
}

/** Supported kline intervals (Binance-style strings; mapped per exchange). */
export type Interval = "1m" | "3m" | "5m" | "15m" | "30m" | "1h" | "4h" | "1d";

/** Milliseconds in one candle of the given interval. */
export function intervalMs(interval: Interval): number {
  const table: Record<Interval, number> = {
    "1m": 60_000,
    "3m": 180_000,
    "5m": 300_000,
    "15m": 900_000,
    "30m": 1_800_000,
    "1h": 3_600_000,
    "4h": 14_400_000,
    "1d": 86_400_000,
  };
  return table[interval];
}

// ── Exchange source adapters ────────────────────────────────────────────────
// Each adapter fetches ONE page of klines ending at/before `endTime`, returned
// ascending by openTime, up to `limit`. The generic pager below composes these
// into arbitrary-length history and windowed queries.

interface PageOpts {
  symbol: string; // Binance-style, e.g. BTCUSDT
  interval: Interval;
  endTime: number; // ms epoch; page covers bars with openTime <= endTime
  limit: number;
}

interface ExchangeSource {
  readonly name: string;
  readonly maxLimit: number;
  fetchPage(opts: PageOpts): Promise<Candle[]>;
}

/**
 * Split a Binance-style symbol into base/quote, e.g. BTCUSDT -> [BTC, USDT].
 * EUR is a quote too, so USDTEUR -> [USDT, EUR] (OKX USDT-EUR, a dollar-vs-euro proxy).
 */
function splitSymbol(symbol: string): { base: string; quote: string } {
  const s = symbol.toUpperCase();
  const m = s.match(/^(.*?)(USDT|USDC|BUSD|FDUSD|TUSD|DAI|USD|EUR)$/);
  if (m && m[1] && m[2]) return { base: m[1], quote: m[2] };
  return { base: s, quote: "USDT" };
}

/** Waits between retries on HTTP 429 (rate limited). Tests set it to [0, 0]. */
export const RATE_LIMIT_BACKOFF_MS: number[] = [1000, 2500];

async function getJson(url: string): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url);
    // A burst of history pages can trip a per-second limit: wait and retry a
    // couple of times instead of failing the whole fetch.
    const wait = RATE_LIMIT_BACKOFF_MS[attempt];
    if (res.status === 429 && wait !== undefined) {
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    return res.json();
  }
}

// --- Binance ---
type BinanceRaw = [number, string, string, string, string, string, number, ...unknown[]];
const binanceSource: ExchangeSource = {
  name: "binance",
  maxLimit: 1000,
  async fetchPage({ symbol, interval, endTime, limit }) {
    const params = new URLSearchParams({
      symbol: symbol.toUpperCase(),
      interval,
      limit: String(Math.min(limit, 1000)),
      endTime: String(endTime),
    });
    const body = (await getJson(`https://api.binance.com/api/v3/klines?${params}`)) as BinanceRaw[];
    return body.map((r) => ({
      openTime: r[0],
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[5]),
      closeTime: r[6],
    }));
  },
};

// --- OKX (history-candles supports deep history; newest-first) ---
const OKX_BAR: Record<Interval, string> = {
  "1m": "1m",
  "3m": "3m",
  "5m": "5m",
  "15m": "15m",
  "30m": "30m",
  "1h": "1H",
  "4h": "4H",
  "1d": "1D",
};
/**
 * Symbols OKX lists only as a USDT perpetual (e.g. MSTR, a stock). Learned on
 * first use: a spot instId that does not exist (code 51001) is retried as
 * `-SWAP` and remembered.
 */
const okxSwapOnly = new Set<string>();
/**
 * OKX_SWAP: comma-separated symbols (e.g. "PUMPUSDT") to read from the OKX
 * USDT perpetual even when a spot market exists, e.g. when the perp's history
 * is longer. Unset (default) keeps spot-first.
 */
function okxForcedSwap(symbol: string): boolean {
  return (process.env.OKX_SWAP ?? "")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .includes(symbol.toUpperCase());
}
const okxSource: ExchangeSource = {
  name: "okx",
  maxLimit: 100,
  async fetchPage({ symbol, interval, endTime, limit }) {
    const { base, quote } = splitSymbol(symbol);
    const spot = `${base}-${quote}`;
    if (okxForcedSwap(symbol)) okxSwapOnly.add(spot);
    const get = async (instId: string) => {
      // `after` returns bars strictly older than the ts; +1 includes endTime's bar.
      const params = new URLSearchParams({
        instId,
        bar: OKX_BAR[interval],
        after: String(endTime + 1),
        limit: String(Math.min(limit, 100)),
      });
      return (await getJson(`https://www.okx.com/api/v5/market/history-candles?${params}`)) as {
        code: string;
        msg?: string;
        data: string[][];
      };
    };
    let json = await get(okxSwapOnly.has(spot) ? `${spot}-SWAP` : spot);
    if (json.code === "51001" && !okxSwapOnly.has(spot)) {
      const swap = await get(`${spot}-SWAP`);
      if (swap.code === "0") {
        okxSwapOnly.add(spot);
        json = swap;
      }
    }
    if (json.code !== "0") throw new Error(`OKX code ${json.code} ${json.msg ?? ""}`.trim());
    const step = intervalMs(interval);
    // data rows: [ts, o, h, l, c, vol, volCcy, volCcyQuote, confirm], newest-first
    return json.data
      .map((r) => {
        const openTime = Number(r[0]);
        return {
          openTime,
          open: Number(r[1]),
          high: Number(r[2]),
          low: Number(r[3]),
          close: Number(r[4]),
          volume: Number(r[5]),
          closeTime: openTime + step - 1,
        };
      })
      .reverse();
  },
};

// --- Bybit (spot kline; newest-first) ---
const BYBIT_INTERVAL: Record<Interval, string> = {
  "1m": "1",
  "3m": "3",
  "5m": "5",
  "15m": "15",
  "30m": "30",
  "1h": "60",
  "4h": "240",
  "1d": "D",
};
const bybitSource: ExchangeSource = {
  name: "bybit",
  maxLimit: 1000,
  async fetchPage({ symbol, interval, endTime, limit }) {
    const params = new URLSearchParams({
      category: "spot",
      symbol: symbol.toUpperCase(),
      interval: BYBIT_INTERVAL[interval],
      end: String(endTime),
      limit: String(Math.min(limit, 1000)),
    });
    const json = (await getJson(`https://api.bybit.com/v5/market/kline?${params}`)) as {
      retCode: number;
      retMsg?: string;
      result?: { list?: string[][] };
    };
    if (json.retCode !== 0) throw new Error(`Bybit retCode ${json.retCode} ${json.retMsg ?? ""}`.trim());
    const step = intervalMs(interval);
    // list rows: [start, o, h, l, c, volume, turnover], newest-first
    return (json.result?.list ?? [])
      .map((r) => {
        const openTime = Number(r[0]);
        return {
          openTime,
          open: Number(r[1]),
          high: Number(r[2]),
          low: Number(r[3]),
          close: Number(r[4]),
          volume: Number(r[5]),
          closeTime: openTime + step - 1,
        };
      })
      .reverse();
  },
};

// --- KuCoin (spot; up to 1500 bars per request, newest-first; times in seconds) ---
const KUCOIN_TYPE: Record<Interval, string> = {
  "1m": "1min",
  "3m": "3min",
  "5m": "5min",
  "15m": "15min",
  "30m": "30min",
  "1h": "1hour",
  "4h": "4hour",
  "1d": "1day",
};
const kucoinSource: ExchangeSource = {
  name: "kucoin",
  maxLimit: 1500,
  async fetchPage({ symbol, interval, endTime, limit }) {
    const { base, quote } = splitSymbol(symbol);
    const step = intervalMs(interval);
    const n = Math.min(limit, 1500);
    // Window by bar start: the last bar opens at or before endTime.
    const lastOpen = Math.floor(endTime / step) * step;
    const params = new URLSearchParams({
      type: KUCOIN_TYPE[interval],
      symbol: `${base}-${quote}`,
      startAt: String(Math.floor((lastOpen - (n - 1) * step) / 1000)),
      endAt: String(Math.floor(lastOpen / 1000) + 1),
    });
    const json = (await getJson(`https://api.kucoin.com/api/v1/market/candles?${params}`)) as {
      code: string;
      msg?: string;
      data?: string[][];
    };
    if (json.code !== "200000") throw new Error(`KuCoin code ${json.code} ${json.msg ?? ""}`.trim());
    // rows: [time(s), open, close, high, low, volume, turnover], newest-first
    return (json.data ?? [])
      .map((r) => {
        const openTime = Number(r[0]) * 1000;
        return {
          openTime,
          open: Number(r[1]),
          high: Number(r[3]),
          low: Number(r[4]),
          close: Number(r[2]),
          volume: Number(r[5]),
          closeTime: openTime + step - 1,
        };
      })
      .filter((c) => c.openTime <= endTime)
      .sort((a, b) => a.openTime - b.openTime)
      .slice(-n);
  },
};

/**
 * GATE_FUTURES: comma-separated symbols (e.g. "GBPUSDUSDT") to read from the
 * Gate USDT-margined perpetual (contract GBPUSD_USDT) instead of Gate spot —
 * for instruments Gate lists only as a perp, such as its FX contracts.
 */
export function gateForcedFutures(symbol: string): boolean {
  return (process.env.GATE_FUTURES ?? "")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .includes(symbol.toUpperCase());
}

/**
 * GATE_FUTURES_PRICE: which Gate futures candle series to read for GATE_FUTURES
 * symbols — "last" (traded price, default), "index" (Gate's multi-source index,
 * contract `index_X`) or "mark" (`mark_X`). A thinly traded perp's last price
 * sits flat for hours; its index keeps tracking the underlying.
 */
export function gateFuturesContract(base: string, quote: string): string {
  const kind = (process.env.GATE_FUTURES_PRICE ?? "last").trim().toLowerCase();
  if (kind !== "last" && kind !== "index" && kind !== "mark") throw new Error(`GATE_FUTURES_PRICE must be last, index or mark, got "${kind}"`);
  return `${kind === "last" ? "" : `${kind}_`}${base}_${quote}`;
}

/** Gate serves only the most recent 10,000 candles per interval; older requests are refused. */
export const GATE_FUTURES_MAX_POINTS = 10_000;

/**
 * Clamp a Gate futures page so it never asks past the 10,000-candle limit
 * (Gate refuses the whole request otherwise). Returns 0 when `endTime` is
 * already older than the limit. A 5-bar margin absorbs clock skew.
 */
export function gateFuturesPageLimit(endTime: number, limit: number, step: number, now: number): number {
  const earliest = now - (GATE_FUTURES_MAX_POINTS - 5) * step;
  const room = Math.floor((endTime - earliest) / step);
  return Math.max(0, Math.min(limit, room));
}

async function fetchGateFuturesPage(contract: string, interval: Interval, endTime: number, limit: number): Promise<Candle[]> {
  const step = intervalMs(interval);
  const n = gateFuturesPageLimit(endTime, Math.min(limit, 1000), step, Date.now());
  if (n === 0) return [];
  const params = new URLSearchParams({ contract, interval, to: String(Math.floor(endTime / 1000)), limit: String(n) });
  const body = (await getJson(`https://api.gateio.ws/api/v4/futures/usdt/candlesticks?${params}`)) as unknown;
  if (!Array.isArray(body)) throw new Error(`Gate futures: unexpected response ${JSON.stringify(body).slice(0, 160)}`);
  // rows: { t: open time (s), o, h, l, c, v: contracts, sum: quote volume }, oldest-first
  return (body as { t: number; o: string; h: string; l: string; c: string; v: number }[])
    .map((r) => {
      const openTime = Number(r.t) * 1000;
      return {
        openTime,
        open: Number(r.o),
        high: Number(r.h),
        low: Number(r.l),
        close: Number(r.c),
        volume: Number(r.v),
        closeTime: openTime + step - 1,
      };
    })
    .filter((c) => c.openTime <= endTime)
    .sort((a, b) => a.openTime - b.openTime);
}

// --- Gate.io (spot; up to 1000 bars per request, oldest-first; times in seconds) ---
const gateSource: ExchangeSource = {
  name: "gate",
  maxLimit: 1000,
  async fetchPage({ symbol, interval, endTime, limit }) {
    const { base, quote } = splitSymbol(symbol);
    if (gateForcedFutures(symbol)) return fetchGateFuturesPage(gateFuturesContract(base, quote), interval, endTime, limit);
    const step = intervalMs(interval);
    const params = new URLSearchParams({
      currency_pair: `${base}_${quote}`,
      interval,
      to: String(Math.floor(endTime / 1000)),
      limit: String(Math.min(limit, 1000)),
    });
    const body = (await getJson(`https://api.gateio.ws/api/v4/spot/candlesticks?${params}`)) as unknown;
    if (!Array.isArray(body)) throw new Error(`Gate: unexpected response`);
    // rows: [time(s), quote volume, close, high, low, open, base volume, closed]
    return (body as string[][])
      .map((r) => {
        const openTime = Number(r[0]) * 1000;
        return {
          openTime,
          open: Number(r[5]),
          high: Number(r[3]),
          low: Number(r[4]),
          close: Number(r[2]),
          volume: Number(r[6]),
          closeTime: openTime + step - 1,
        };
      })
      .filter((c) => c.openTime <= endTime)
      .sort((a, b) => a.openTime - b.openTime);
  },
};

export const SOURCES: Record<string, ExchangeSource> = {
  binance: binanceSource,
  okx: okxSource,
  bybit: bybitSource,
  kucoin: kucoinSource,
  gate: gateSource,
};

/**
 * Ordered, de-duplicated source chain: `names` if given (a caller's own chain,
 * e.g. the imbalance watcher's), else FEED_SOURCE + FEED_FALLBACKS.
 */
export function resolveChain(names?: readonly string[]): ExchangeSource[] {
  const primary = (process.env.FEED_SOURCE ?? "binance").trim().toLowerCase();
  const fallbacks = (process.env.FEED_FALLBACKS ?? "okx,bybit")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const wanted = names !== undefined && names.length > 0 ? names.map((n) => n.trim().toLowerCase()) : [primary, ...fallbacks];
  names = wanted.filter((n, i, a) => n !== "" && a.indexOf(n) === i);
  const chain = names.map((n) => SOURCES[n]).filter((s): s is ExchangeSource => s !== undefined);
  return chain.length > 0 ? chain : [binanceSource];
}

/** Page backwards through one source until `count` candles (ascending). */
async function pageBackward(
  source: ExchangeSource,
  symbol: string,
  interval: Interval,
  count: number,
  endTime: number
): Promise<Candle[]> {
  const step = intervalMs(interval);
  const byTime = new Map<number, Candle>();
  let end = endTime;
  while (byTime.size < count) {
    const want = Math.min(source.maxLimit, Math.max(1, count - byTime.size));
    const page = await source.fetchPage({ symbol, interval, endTime: end, limit: want });
    if (page.length === 0) break;
    for (const c of page) byTime.set(c.openTime, c);
    const first = page[0];
    if (first === undefined) break;
    end = first.openTime - step;
    if (page.length < want) break; // no more history available
  }
  return [...byTime.values()].sort((a, b) => a.openTime - b.openTime);
}

/** Run `fn` against each source in the chain, falling through on any failure. */
async function withFallback<T>(
  fn: (s: ExchangeSource) => Promise<T>,
  nonEmpty: (t: T) => boolean,
  sources?: readonly string[]
): Promise<T> {
  const chain = resolveChain(sources);
  const errors: string[] = [];
  for (let i = 0; i < chain.length; i++) {
    const source = chain[i];
    if (source === undefined) continue;
    try {
      const result = await fn(source);
      if (nonEmpty(result)) {
        if (i > 0) console.warn(`[feed] primary unavailable; using fallback source "${source.name}"`);
        return result;
      }
      errors.push(`${source.name}: empty`);
    } catch (err) {
      errors.push(`${source.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`all feed sources failed — ${errors.join(" | ")}`);
}

/**
 * Fetch up to `limit` klines ending at now (or within [startTime, endTime]),
 * from the configured source chain. Throws only if EVERY source fails, so a
 * geo-blocked Binance transparently falls through to OKX/Bybit.
 */
export async function fetchKlines(opts: {
  symbol: string;
  interval: Interval;
  limit?: number;
  startTime?: number;
  endTime?: number;
}): Promise<Candle[]> {
  const limit = Math.min(opts.limit ?? 500, 1000);
  const end = opts.endTime ?? Date.now();
  return withFallback(
    async (source) => {
      let page = await pageBackward(source, opts.symbol, opts.interval, limit, end);
      if (opts.startTime !== undefined) page = page.filter((c) => c.openTime >= opts.startTime!);
      if (opts.endTime !== undefined) page = page.filter((c) => c.openTime <= opts.endTime!);
      return page.slice(-limit);
    },
    (page) => page.length > 0
  );
}

/**
 * Fetch a long history by paging backwards until at least `count` candles.
 * Used by the backtester/profiler to assemble weeks/months of data.
 */
export async function fetchHistory(opts: {
  symbol: string;
  interval: Interval;
  count: number;
  endTime?: number;
  /** Source chain for this call; default FEED_SOURCE + FEED_FALLBACKS. */
  sources?: readonly string[];
}): Promise<Candle[]> {
  const end = opts.endTime ?? Date.now();
  return withFallback(
    (source) => pageBackward(source, opts.symbol, opts.interval, opts.count, end),
    (out) => out.length > 0,
    opts.sources
  );
}

/** Serialize candles to the compact fixture format loaded by `parseFixture`. */
export function candlesToFixture(candles: readonly Candle[]): string {
  return JSON.stringify(candles);
}

/** Load candles from a JSON fixture string (array of Candle). */
export function parseFixture(json: string): Candle[] {
  const arr = JSON.parse(json) as Candle[];
  if (!Array.isArray(arr)) throw new Error("Fixture is not a candle array");
  return arr;
}
