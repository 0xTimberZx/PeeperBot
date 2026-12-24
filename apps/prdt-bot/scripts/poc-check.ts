// POC check for 2026-12-23: did two small binary bets (~15:47:30 UTC) make the
// BTC volume POC? Research only — reads public market data and Arbitrum logs.
//
//   npx tsx scripts/poc-check.ts exchange   # check 1: OKX (1m + 1s) and Gate / KuCoin 1m
//   npx tsx scripts/poc-check.ts onchain    # check 2: the Speed Markets bet's receipt
//   npx tsx scripts/poc-check.ts baserate   # check 3: entry-to-POC distance, 365d of OKX 5m
//
// Each stage writes its section to $OUT_DIR (default ./reports/poc-check-parts).
// The wallet that placed the bet is never printed: it is "the user's wallet".

import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fetchHistory, type Candle, type Interval } from "../src/feed/binance.js";
import { ARBITRUM_RPC, SPEED_MARKETS_AMM, TOPIC_CREATED, USDC, decodeCreated, fetchRecentBets, makeRpc, type RawLog } from "../src/feed/speedMarkets.js";
import { binSplit, classifyLog, entryPocDistance, fixedProfile, median, mulberry32, poc, quantile, shareAtOrBelow } from "../src/analysis/pocCheck.js";

const OUT = process.env.OUT_DIR ?? "reports/poc-check-parts";
const CACHE = process.env.CACHE_DIR ?? OUT;
mkdirSync(OUT, { recursive: true });

const T = (s: string): number => Date.parse(`2026-12-23T${s}Z`);
const iso = (ms: number): string => new Date(ms).toISOString().replace(".000Z", "Z");
const hhmm = (ms: number): string => new Date(ms).toISOString().slice(11, 19);
const f = (x: number, d = 2): string => x.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });

// Entry prices. The PRDT bet is off-chain: its strike and time are as the user gave
// them. The Speed Markets strike and time are read from the chain (check 2). The
// user later gave 46,687.70 as the Speed strike; on-chain that is the market's
// finalPrice (the 16:17:38 settlement), so it is kept as a reference row.
const ENTRIES = [
  { name: "PRDT Pro UP 30m (user-stated, 15:47:30)", strike: 46_510.62, at: T("15:47:30") },
  { name: "Speed DOWN on-chain strike (15:52:38)", strike: 46_591.56, at: T("15:52:38") },
  { name: "46,687.70 (user's corrected figure; on-chain finalPrice)", strike: 46_687.7, at: T("15:52:38") },
];
const WINDOWS = [
  { label: "15:46–15:49 (stated entry time)", from: T("15:46:00"), to: T("15:49:00"), cut: T("15:47:00") },
  { label: "15:51–15:54 (Speed bet's on-chain time)", from: T("15:51:00"), to: T("15:54:00"), cut: T("15:52:00") },
];
const WIDTH = 10;

// --- check 1 -------------------------------------------------------------

async function okx1s(from: number, to: number): Promise<Candle[]> {
  // OKX history-candles with bar=1s: newest-first, `after` = strictly older than ts.
  const byTime = new Map<number, Candle>();
  let after = to + 1000;
  while (after > from) {
    const url = `https://www.okx.com/api/v5/market/history-candles?instId=BTC-USDT&bar=1s&limit=100&after=${after}`;
    type OkxReply = { code: string; msg?: string; data: string[][] };
    let json: OkxReply | null = null;
    for (let a = 0; a < 6; a++) {
      const r = await fetch(url);
      if (r.status === 429) {
        await new Promise((res) => setTimeout(res, 500 * 2 ** a));
        continue;
      }
      json = (await r.json()) as OkxReply;
      if (json.code === "50011") {
        await new Promise((res) => setTimeout(res, 500 * 2 ** a));
        continue;
      }
      break;
    }
    const got = json as OkxReply | null;
    if (got === null || got.code !== "0") throw new Error(`OKX 1s: ${got?.code} ${got?.msg ?? ""}`);
    json = got;
    if (json.data.length === 0) break;
    for (const r of json.data) {
      const t = Number(r[0]);
      if (t >= from && t <= to) byTime.set(t, { openTime: t, open: +r[1]!, high: +r[2]!, low: +r[3]!, close: +r[4]!, volume: +r[5]!, closeTime: t + 999 });
    }
    after = Number(json.data[json.data.length - 1]![0]);
    await new Promise((res) => setTimeout(res, 110));
  }
  return [...byTime.values()].sort((a, b) => a.openTime - b.openTime);
}

function exchangeSection(name: string, bars: Candle[], stepMs: number, ctxFrom: number, ctxTo: number, profFrom: number, profTo: number): string[] {
  const L: string[] = [];
  const ctx = bars.filter((b) => b.openTime >= ctxFrom && b.openTime < ctxTo);
  // Per-minute volume (1s bars are summed per minute).
  const perMin = new Map<number, number>();
  for (const b of ctx) {
    const m = Math.floor(b.openTime / 60_000) * 60_000;
    perMin.set(m, (perMin.get(m) ?? 0) + b.volume);
  }
  const mins = [...perMin.entries()].sort((a, b) => a[0] - b[0]);
  const inWin = (t: number): boolean => WINDOWS.some((w) => t >= w.from && t < w.to);
  const surround = mins.filter(([t]) => !inWin(t)).map(([, v]) => v);
  const med = median(surround);
  L.push(`  ${name}: ${ctx.length} bars (${stepMs === 1000 ? "1s" : "1m"}) in ${hhmm(ctxFrom)}–${hhmm(ctxTo)} UTC, ${mins.length} minutes covered`);
  L.push(`    median 1m volume of the other ${surround.length} minutes: ${f(med, 4)} BTC  (p90 ${f(quantile(surround, 0.9), 4)}, max ${f(Math.max(...surround), 4)})`);
  for (const w of WINDOWS) {
    const ms = mins.filter(([t]) => t >= w.from && t < w.to);
    L.push(`    ${w.label}: ${ms.map(([t, v]) => `${hhmm(t).slice(0, 5)} ${f(v, 4)} BTC (${f(v / med, 2)}x)`).join(", ")}`);
  }
  if (stepMs === 1000) {
    for (const [a, z] of [["15:47:25", "15:47:45"], ["15:52:30", "15:52:45"]] as const) {
      const sb = bars.filter((b) => b.openTime >= T(a) && b.openTime < T(z));
      L.push(`    1s bars ${a}–${z} (time low–high volume BTC): ${sb.map((b) => `${hhmm(b.openTime).slice(3)} ${f(b.low, 1)}–${f(b.high, 1)} ${f(b.volume, 4)}`).join("; ")}`);
    }
  }
  const prof = bars.filter((b) => b.openTime >= profFrom && b.openTime < profTo);
  const profile = fixedProfile(prof, WIDTH);
  const p = poc(profile, WIDTH);
  if (p === null) {
    L.push(`    profile ${hhmm(profFrom)}–${hhmm(profTo)}: no volume`);
    return L;
  }
  const top = [...profile.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  L.push(`    session profile ${hhmm(profFrom)}–${hhmm(profTo)} UTC, $${WIDTH} bins, ${f(p.total, 3)} BTC total:`);
  L.push(`      POC $${f(p.lo, 0)}–${f(p.hi, 0)}: ${f(p.volume, 3)} BTC = ${f((100 * p.volume) / p.total, 1)}% of session`);
  for (const w of WINDOWS) {
    const sp = binSplit(prof, WIDTH, p.bin, w.cut);
    L.push(`      POC volume before ${hhmm(w.cut).slice(0, 5)}: ${f(sp.before, 3)} BTC (${f((100 * sp.before) / p.volume, 1)}%), from ${hhmm(w.cut).slice(0, 5)} on: ${f(sp.after, 3)} BTC (${f((100 * sp.after) / p.volume, 1)}%)`);
    const pre = poc(fixedProfile(prof.filter((b) => b.openTime < w.cut), WIDTH), WIDTH);
    if (pre) L.push(`        POC of 15:00–${hhmm(w.cut).slice(0, 5)} alone: $${f(pre.lo, 0)}–${f(pre.hi, 0)}`);
  }
  L.push(`      top bins: ${top.map(([k, v]) => `$${k * WIDTH}–${(k + 1) * WIDTH} ${f(v, 2)}`).join(" | ")}`);
  for (const e of ENTRIES) {
    const k = Math.floor(e.strike / WIDTH);
    const v = profile.get(k) ?? 0;
    const rank = [...profile.values()].filter((x) => x > v).length + 1;
    const cut = Math.floor(e.at / 60_000) * 60_000;
    const sp = binSplit(prof, WIDTH, k, cut);
    L.push(`      ${e.name} ${f(e.strike)} -> bin $${k * WIDTH}–${(k + 1) * WIDTH}: ${f(v, 3)} BTC, rank ${rank}/${profile.size}, $${f(Math.abs(e.strike - p.price), 0)} from POC mid; before ${hhmm(cut).slice(0, 5)} ${f(sp.before, 3)} / after ${f(sp.after, 3)}`);
  }
  return L;
}

async function exchange(): Promise<void> {
  const ctxFrom = T("14:30:00");
  const ctxTo = T("16:30:00");
  const profFrom = T("15:00:00");
  const profTo = T("16:20:00");
  if (Date.now() < ctxTo) throw new Error("run after 16:30 UTC so the windows are complete");
  const L: string[] = [`CHECK 1 — exchange volume at entry (fetched ${iso(Date.now())})`];
  for (const src of ["okx", "gate", "kucoin"]) {
    try {
      const bars = (await fetchHistory({ symbol: "BTCUSDT", interval: "1m" as Interval, count: 125, endTime: ctxTo - 60_000, sources: [src] })).filter((b) => b.openTime >= ctxFrom && b.openTime < ctxTo);
      L.push(...exchangeSection(`${src.toUpperCase()} BTC-USDT spot 1m`, bars, 60_000, ctxFrom, ctxTo, profFrom, profTo));
    } catch (e) {
      L.push(`  ${src}: BLOCKED/FAILED — ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  try {
    const s1 = await okx1s(ctxFrom, ctxTo - 1000);
    L.push(...exchangeSection("OKX BTC-USDT spot 1s", s1, 1000, ctxFrom, ctxTo, profFrom, profTo));
  } catch (e) {
    L.push(`  OKX 1s: FAILED — ${e instanceof Error ? e.message : String(e)}`);
  }
  L.push(`  (Binance and Bybit are geo-blocked from this machine: Binance "restricted location", Bybit CloudFront country block.)`);
  writeFileSync(join(OUT, "check1.txt"), L.join("\n") + "\n");
  console.log(L.join("\n"));
}

// --- check 2 -------------------------------------------------------------

async function onchain(): Promise<void> {
  const L: string[] = ["CHECK 2 — what the Speed Markets bet did on-chain (Arbitrum One)"];
  L.push("  Covers only the Speed Markets bet: PRDT keeps bets off-chain, so the PRDT UP bet has no transaction to inspect.");
  const since = T("15:00:00");
  const c0 = await fetchRecentBets(null, since);
  const c = { ...c0, bets: c0.bets.filter((b) => b.createdAt < T("16:30:00")) };
  const cands = c.bets.filter((b) => b.asset === "BTC" && b.direction === "DOWN");
  const byStrike = c.bets.filter((b) => Math.abs(b.strikePrice - 46_687.7) < 1);
  L.push(`  SpeedMarketsAMM ${SPEED_MARKETS_AMM}: ${c.bets.length} bets created 15:00–16:30 UTC, ${cands.length} BTC DOWN.`);
  L.push(`  Search by the corrected strike 46,687.70 (±$1, any asset/direction): ${byStrike.length} market(s).`);
  const want = (b: (typeof cands)[number]) => Math.abs(b.strikeTime - T("16:17:38")) < 2000 && b.buyin <= 3_000_000; // logged buy-in is net of fees
  const hit = cands.filter(want);
  L.push(`  Search by BTC DOWN + expiry 16:17:38 + logged buy-in ≤ 3.00: ${hit.length} market(s).`);
  const bet = hit[0];
  if (!bet) {
    L.push("  NOT FOUND — nearest BTC DOWN candidates:");
    for (const b of cands.slice(0, 10)) L.push(`    created ${iso(b.createdAt)} strike ${b.strikePrice} expiry ${iso(b.strikeTime)} buyin ${b.buyin}`);
    writeFileSync(join(OUT, "check2.txt"), L.join("\n") + "\n");
    console.log(L.join("\n"));
    return;
  }
  const wallet = bet.wallet.toLowerCase();
  const rpcs = makeRpc(ARBITRUM_RPC);
  const logs = (await rpcs.call("eth_getLogs", [{ address: SPEED_MARKETS_AMM, topics: [[TOPIC_CREATED]], fromBlock: "0x" + bet.block.toString(16), toBlock: "0x" + bet.block.toString(16) }])) as (RawLog & { transactionHash: string })[];
  const own = logs.find((l) => decodeCreated(l).market === bet.market)!;
  const txHash = own.transactionHash;
  const rc = (await rpcs.call("eth_getTransactionReceipt", [txHash])) as { status: string; to: string; from: string; gasUsed: string; logs: { address: string; topics: string[]; data: string }[] };
  const tx = (await rpcs.call("eth_getTransactionByHash", [txHash])) as { to: string; input: string; value: string };
  // Contracts seen in this receipt. Names from @thales-dao/contracts deployments.json
  // (arbitrumOne) where listed; the pool via its token0/token1/factory/fee getters.
  const NAMES: Record<string, string> = {
    [SPEED_MARKETS_AMM.toLowerCase()]: "SpeedMarketsAMM",
    "0x905d1732f7639a402b1e0ffcc2ced2270fc16812": "SpeedMarketsAMMCreator",
    [USDC]: "USDC (native)",
    "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9": "USDT0",
    "0xbe3ad6a5669dc0b8b12febc03608860c31e2eef6": "Uniswap V3 USDC/USDT0 0.01% pool",
    "0x8ebbf37c80afe0fcfa569deac810bde641225e4f": "proxy A (same owner() as SpeedMarketsAMMCreator; did the swap)",
    "0x4952802b950e3f2f45eaf550f25546b188b3648a": "proxy B (same owner() as SpeedMarketsAMMCreator; got a fee)",
    "0x223752eb475098e79d10937480df93864d7efb83": "unidentified contract C",
  };
  const DEC: Record<string, [number, string]> = { [USDC]: [6, "USDC"], "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9": [6, "USDT0"] };
  // Hashes and the market address resolve to the wallet on any explorer: shorten them.
  const short = (h: string): string => `${h.slice(0, 10)}…${h.slice(-4)}`;
  const label = (a: string): string => {
    const x = a.toLowerCase();
    if (x === wallet) return "the user's wallet";
    if (x === bet.market) return "the new market contract";
    return NAMES[x] ?? x;
  };
  L.push(`  Bet: created ${iso(bet.createdAt)} (block ${bet.block}), BTC DOWN, strike ${bet.strikePrice}, expiry ${iso(bet.strikeTime)}, buy-in ${(bet.buyin / 1e6).toFixed(6)}, collateral ${bet.collateral === undefined ? "n/a" : bet.collateral}`);
  L.push(`  Market contract: ${short(bet.market)} (shortened; full address and tx hash withheld because they resolve to the user's wallet)`);
  L.push(`  Tx ${short(txHash)}: status ${rc.status === "0x1" ? "success" : rc.status}, from the user's wallet, to ${label(rc.to ?? tx.to)}, ETH value ${BigInt(tx.value)} wei, method selector ${tx.input.slice(0, 10)}, gas used ${parseInt(rc.gasUsed, 16)}`);
  L.push(`  Logs in the receipt (${rc.logs.length}):`);
  const classified = rc.logs.map((l, i) => classifyLog(l, i));
  const unknown = new Set<string>();
  for (const k of classified) {
    let extra = "";
    if (k.transfer) {
      const [dec, sym] = DEC[k.contract] ?? [0, "(raw)"];
      extra = `  ${label(k.transfer.from)} -> ${label(k.transfer.to)}  ${(Number(k.transfer.amount) / 10 ** dec).toFixed(dec)} ${sym}`;
    }
    if (k.isSwap) {
      const raw = rc.logs[k.index]!.data;
      const a0 = BigInt.asIntN(256, BigInt("0x" + raw.slice(2, 66)));
      const a1 = BigInt.asIntN(256, BigInt("0x" + raw.slice(66, 130)));
      extra = `  amount0 (USDC) ${(Number(a0) / 1e6).toFixed(6)}, amount1 (USDT0) ${(Number(a1) / 1e6).toFixed(6)}  (pool's view: + in, − out)`;
    }
    if (k.event.startsWith("unknown")) unknown.add(k.contract);
    L.push(`    #${k.index} ${label(k.contract)}  ${k.event}${k.isSwap ? "  <-- SWAP" : ""}${extra}`);
  }
  const swaps = classified.filter((k) => k.isSwap);
  const contracts = [...new Set(classified.map((k) => k.contract))];
  L.push(`  Contracts emitting logs: ${contracts.map(label).join(", ")}`);
  L.push(`  Swap / trade events on any DEX or venue: ${swaps.length === 0 ? "NONE" : `${swaps.length} — ${swaps.map((k) => label(k.contract)).join(", ")}`}`);
  const tokens = [...new Set(classified.filter((k) => k.transfer).map((k) => label(k.contract)))];
  L.push(`  Tokens moved: ${tokens.join(", ")}. No BTC, WBTC or any BTC-denominated token is moved or traded in this transaction.`);
  if (unknown.size > 0) L.push(`  Unclassified topics came from: ${[...unknown].map(label).join(", ")}`);
  // The market contract's own state (getter selectors = keccak256 of the signature, first 4 bytes).
  const get = async (sel: string): Promise<bigint> => BigInt.asIntN(256, BigInt((await rpcs.call("eth_call", [{ to: bet.market, data: sel }, "latest"])) as string));
  const strike = Number(await get("0xc52987cf")) / 1e8;
  const final = Number(await get("0xa6b513ee")) / 1e8;
  const resolved = (await get("0x3f6fa655")) !== 0n;
  const result = Number(await get("0x65372147"));
  const dir = Number(await get("0x645539ed"));
  const won = (await get("0x3a2c1e55")) !== 0n;
  const payout = Number(await get("0x63bd1d4a")) / 1e6;
  L.push(`  Market contract state (read ${iso(Date.now())}): strikePrice ${strike}, finalPrice ${final}, resolved ${resolved}, direction ${dir === 1 ? "Down" : "Up"}, result ${result === 1 ? "Down" : "Up"}, isUserWinner ${won}, payout ${payout.toFixed(6)} USDC`);
  L.push(`  => 46,687.70 is the market's finalPrice (Pyth price at 16:17:38), not its strike. Price settled ABOVE the 46,591.56 strike, so the DOWN bet ${won ? "won" : "did not win"} per the contract.`);
  writeFileSync(join(OUT, "check2.txt"), L.join("\n") + "\n");
  console.log(L.join("\n"));
}

// --- check 3 -------------------------------------------------------------

async function baserate(): Promise<void> {
  const step = 300_000;
  const end = T("15:50:00"); // last bar needed: the 15:50 bar holding the 15:52:38 entry
  const cacheFile = join(CACHE, "okx-5m-365d.json");
  let bars: Candle[];
  if (existsSync(cacheFile)) bars = JSON.parse(readFileSync(cacheFile, "utf8")) as Candle[];
  else {
    const count = 365 * 288 + 48 + 10;
    bars = await fetchHistory({ symbol: "BTCUSDT", interval: "5m", count, endTime: end + step * 2, sources: ["okx"] });
    writeFileSync(cacheFile, JSON.stringify(bars));
  }
  bars = bars.filter((b) => b.openTime <= end + step);
  const L: string[] = [`CHECK 3 — base rate: distance from a random entry to the prior-window POC (OKX BTC-USDT 5m, $${WIDTH} bins)`];
  L.push(`  ${bars.length} bars ${iso(bars[0]!.openTime)} → ${iso(bars[bars.length - 1]!.openTime)}; entry price = open of the entry bar; 5,000 entries, seed 20261223`);
  const firstEntry = Math.max(48, bars.findIndex((b) => b.openTime >= end - 365 * 86_400_000));
  const rnd = mulberry32(20261223);
  const d2: number[] = [];
  const d4: number[] = [];
  let skipped = 0;
  const lastEntry = bars.findIndex((b) => b.openTime >= T("00:00:00")) - 1; // keep today out of the sample
  while (d2.length < 5000) {
    const i = firstEntry + Math.floor(rnd() * (lastEntry - firstEntry + 1));
    const a = entryPocDistance(bars, i, 24, WIDTH, step);
    const b = entryPocDistance(bars, i, 48, WIDTH, step);
    if (a === null || b === null) {
      skipped++;
      continue;
    }
    d2.push(a);
    d4.push(b);
  }
  const pocBefore = (lb: number, at: number): number => {
    const iAt = bars.findIndex((x) => x.openTime === at);
    return poc(fixedProfile(bars.slice(iAt - lb, iAt), WIDTH), WIDTH)!.price; // whole bars strictly before `at`
  };
  const row = (name: string, d: number[], lb: number): void => {
    L.push(`  ${name}: median $${f(median(d), 0)}, p25 $${f(quantile(d, 0.25), 0)}, p75 $${f(quantile(d, 0.75), 0)}; within $25: ${f(100 * shareAtOrBelow(d, 25), 1)}%, $50: ${f(100 * shareAtOrBelow(d, 50), 1)}%, $100: ${f(100 * shareAtOrBelow(d, 100), 1)}%`);
    for (const e of ENTRIES) {
      const at = Math.floor(e.at / step) * step; // the 5m bar the entry falls in
      const pc = pocBefore(lb, at);
      const x = Math.abs(e.strike - pc);
      L.push(`    today ${e.name} ${f(e.strike)}: POC of the ${lb / 12}h before ${hhmm(at).slice(0, 5)} = $${f(pc, 0)}, distance $${f(x, 0)} → ${f(100 * shareAtOrBelow(d, x), 1)}% of random entries are this close or closer`);
    }
  };
  row("prior 2h (24 bars)", d2, 24);
  row("session from 4h before (48 bars)", d4, 48);
  L.push(`  (${skipped} draws skipped for gaps in the data; today's windows hold whole 5m bars before the bar each entry falls in; today is excluded from the random sample.)`);
  writeFileSync(join(OUT, "check3.txt"), L.join("\n") + "\n");
  console.log(L.join("\n"));
}

const stage = process.argv[2];
const run = { exchange, onchain, baserate }[stage ?? ""];
if (!run) {
  console.error("usage: tsx scripts/poc-check.ts exchange|onchain|baserate");
  process.exit(2);
}
run().catch((e) => {
  console.error(e);
  process.exit(1);
});
