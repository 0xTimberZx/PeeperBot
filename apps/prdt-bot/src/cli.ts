#!/usr/bin/env -S tsx
// PeeperBot CLI. Three subcommands:
//   backtest  — simulate the strategy over historical Binance candles and print
//               a full performance + counterfactual report.
//   run       — start the live signal/alert loop (dry-run unless LIVE_TRADING).
//   report    — replay the journal and print the performance report.
//
// All configuration comes from env/.env (see config.ts). Flags override a few
// common knobs for quick experiments.

import { loadConfig, type BotConfig } from "./config.js";
import { createStrategy, listStrategies } from "./strategy/registry.js";
import { candlesToFixture, fetchHistory, fetchKlines, intervalMs, parseFixture, type Candle, type Interval } from "./feed/binance.js";
import { runBacktest, alignedSignalProvider, type ExternalContextProvider } from "./engine/backtest.js";
import { formatBacktest } from "./analysis/backtestFormat.js";
import { detectAndProfile, formatProfile } from "./analysis/spikeProfile.js";
import { buildReport, formatReport } from "./analysis/report.js";
import { JsonlJournal } from "./journal/store.js";
import { AlertDispatcher, ConsoleChannel, TelegramChannel, DiscordChannel, type AlertChannel } from "./alerts.js";
import { DryRunExecutor, OnchainExecutor, type Executor } from "./execution.js";
import { LiveEngine } from "./engine/live.js";
import { makeBrokerForceProvider } from "./brokerforce/volatility.js";
import { CoreBottomWatcher, watchConfigFromEnv } from "./watch/run.js";
import { evaluateEntry, verdictForSide } from "./analysis/entryCheck.js";
import {
  adverseFraction,
  excursions,
  bandTouches,
  volumeProfile,
  distanceToPocPct,
  baselineAdverse,
  percentileRank,
  isAdverse,
  mean,
  topVolumeNodes,
  type Side,
} from "./analysis/entryAutopsy.js";
import { analyzeLeadLag, formatLeadLag, wilsonLower, DEFAULT_LEADLAG_PARAMS, type LeadLagParams } from "./analysis/leadLag.js";
import { analyzeFade, formatFade, DEFAULT_FADE_PARAMS, type FadeParams, type FadeSide } from "./analysis/fade.js";
import { FadeWatcher, FadeJournal, NEAR_LOW_FILTER, SKIPPED_NOT_NEAR_LOW, TOP_OF_RANGE, confirmJoined, fadeWatchConfigFromEnv, inNyOpenWindow, isNearLowCall, isTopOfRange, scoreFadeCalls, type FadeCall } from "./watch/fadeWatch.js";
import { AaveHealthMonitor, aaveConfigFrom } from "./watch/aaveHealthRun.js";
import { FadeOutcomeLog, TelegramInbox, callKey, formatRecord, latestOutcomes, withAutoMissed, yourRecord } from "./watch/fadeReplies.js";
import { SubscriberStore } from "./watch/subscribers.js";
import { DeribitDailyNote, DeribitOiLogger, snapshotSummary } from "./feed/deribitOptions.js";
import { ImbalanceWatcher, imbalanceConfigFromEnv } from "./watch/imbalanceWatch.js";
import { describeGap, describeStats, fmtPrice } from "./analysis/imbalance.js";
import { analyzeBand, formatBand, DEFAULT_BAND_PARAMS, type BandParams } from "./analysis/band.js";
import { upDownTrades, upDownStats, formatUpDown, thirdsOf, DEFAULT_UPDOWN_PARAMS } from "./analysis/updown.js";
import { vaTrades, formatVa, DEFAULT_VA_PARAMS } from "./analysis/vaBreakout.js";
import { formatHedge, DEFAULT_HEDGE_PARAMS, HEDGE_SIZES, LEVERAGES, type HedgeTrade } from "./analysis/hedge.js";
import { findFadeEvents } from "./analysis/fade.js";
import { buildPairs, clockCalls, formatMiddle, type Call } from "./analysis/middle.js";
import { parseLoggedAlerts, dedupeLogged, mergeJournal, rebuildCalls, roundingMargin, toJsonl, type LoggedAlert } from "./analysis/journalRebuild.js";
import { analyzePostExpiry, formatPostExpiry, parseAlertLog, dedupeAlerts, type LiveAlert } from "./analysis/postExpiry.js";
import { alignSeries } from "./analysis/leadLag.js";
import { scoreBets, CONTROL_K, bars5, formatBursts, isShort, HOLDS, runBurstGrid, GRID_WINDOWS_MIN, GRID_MIN_LOSERS, type BurstBet } from "./analysis/speedBursts.js";
import { roundsToBets, summarizeRounds } from "./analysis/pancakeBursts.js";
import { syncRounds, BSC_RPC, PANCAKE_PREDICTION_BTC, type RoundsCache } from "./feed/pancakePrediction.js";
import { syncSpeedBets, countChained, fillCollateral, isStableBet, STABLES, ARBITRUM_RPC, SPEED_MARKETS_AMM, CHAINED_SPEED_MARKETS_AMM, DEFAULT_FROM_BLOCK, type SpeedCache } from "./feed/speedMarkets.js";
import { spamEvents, scoreSpam, formatSpamRows, followStats, formatFollowStats, parseBands, controlRows, formatControlRows, shortRunRules, alertsPerDay, DEFAULT_SPAM_PARAMS, type SpamParams } from "./analysis/speedSpam.js";
import { SpeedSpamWatcher } from "./watch/speedSpamWatch.js";
import { FadeReviewLog } from "./watch/fadeReview.js";
import {
  readStage, SandwichLog, sandwichOutcome, stageLine, summarizeSandwiches,
  type SandwichOutcome, type SandwichRecord, type Stage,
} from "./watch/confidence.js";
import { GRADES, GRADE_LABEL } from "./analysis/callReview.js";
import { analyzePivotFollow, formatPivotFollow, DEFAULT_PIVOTFOLLOW_PARAMS, type PivotFollowParams } from "./analysis/pivotFollow.js";
import { RegimeMonitor, regimeConfigFromEnv } from "./regime/run.js";
import { TraderFollowWatcher, followConfigFromEnv, sourceFromEnv, makePriceAt, venueWarnings } from "./social/run.js";
import { FileTweetSource } from "./social/fileTweetSource.js";
import { formatSignal, sampleSignal } from "./social/traderWatch.js";
import { FollowJournal } from "./social/followJournal.js";
import { scoreCalls, formatFollowReport } from "./social/scoreFollow.js";
import { breakevenWinRate } from "./social/venue.js";
import { PrdtTradeStore } from "./journal/prdtStore.js";
import {
  evaluateTrade,
  aggregate,
  classifyVolume,
  type PrdtTrade,
  type TradeResult,
  type Dir,
  type VolDay,
} from "./analysis/prdtJournal.js";
import {
  evaluatePosition,
  evaluateProfitGuard,
  numSetting,
  setting,
  sampleBody,
  type PositionSpec,
  type ProfitGuardParams,
  type ProfitGuardState,
  type Side as PosSide,
} from "./watch/positionWatch.js";
import { access, readFile, readdir } from "node:fs/promises";
import { constants as fsConstants, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

interface PosState {
  latched: string[]; // level labels already alerted this episode
  guard: ProfitGuardState | null; // profit give-back peak/armed state
}

/** Load the poswatch persisted state (per-level latch + profit-guard peak). */
function loadPosState(statePath: string): PosState {
  try {
    const s = JSON.parse(readFileSync(statePath, "utf8")) as Partial<PosState>;
    return { latched: Array.isArray(s.latched) ? s.latched : [], guard: s.guard ?? null };
  } catch {
    return { latched: [], guard: null };
  }
}

/** Persist the latch + guard state for the next cron tick. */
function savePosState(statePath: string, state: PosState): void {
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify(state, null, 2));
  } catch (err) {
    console.error("[poswatch] could not persist state:", (err as Error).message);
  }
}

async function ensureFileReadable(path: string): Promise<void> {
  try {
    await access(path, fsConstants.R_OK);
  } catch {
    throw new Error(`Fixture file not accessible: ${path}`);
  }
}

function parseFlags(argv: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a && a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags.set(key, next);
        i++;
      } else {
        flags.set(key, "true");
      }
    }
  }
  return flags;
}

function buildDispatcher(cfg: BotConfig): AlertDispatcher {
  const channels: AlertChannel[] = [new ConsoleChannel()];
  const { telegramBotToken, telegramChatId, discordWebhookUrl } = cfg.alerts;
  if (telegramBotToken && telegramChatId) {
    channels.push(new TelegramChannel(telegramBotToken, telegramChatId));
  }
  if (discordWebhookUrl) channels.push(new DiscordChannel(discordWebhookUrl));
  return new AlertDispatcher(channels);
}

function buildExecutor(cfg: BotConfig): Executor {
  return cfg.onchain.liveTrading ? new OnchainExecutor(cfg.onchain) : new DryRunExecutor();
}

/** Resolve the trading side from --side (override) or config (TRADE_SIDE env). */
function resolveSide(flags: Map<string, string>, cfg: BotConfig): "UP" | "DOWN" | undefined {
  const raw = (flags.get("side") ?? cfg.side ?? "").toUpperCase();
  if (raw === "UP" || raw === "DOWN") return raw;
  return undefined;
}

/**
 * Load candles from --fixture (via `fixtureFlag`), or fetch `count` from
 * Binance. When the live fetch fails and a fallback fixture is configured
 * (BACKTEST_FIXTURE_PATH), fall back to it instead of dying — keeps offline
 * runs working without flags.
 */
async function loadCandles(
  flags: Map<string, string>,
  fixtureFlag: string,
  symbol: string,
  interval: BotConfig["interval"],
  count: number,
  fallbackFixture: string | null = null
): Promise<Candle[]> {
  const fixture = flags.get(fixtureFlag);
  if (fixture) {
    await ensureFileReadable(fixture);
    const candles = parseFixture(await readFile(fixture, "utf8"));
    console.log(`Loaded ${candles.length} candles from fixture ${fixture}`);
    return candles;
  }
  console.log(`Fetching ${count} ${interval} candles for ${symbol} from Binance…`);
  try {
    const candles = await fetchHistory({ symbol, interval, count });
    console.log(`Got ${candles.length} candles.`);
    return candles;
  } catch (err) {
    if (!fallbackFixture) throw err;
    console.warn(
      `Live Binance fetch failed (${err instanceof Error ? err.message : String(err)}). ` +
        `Falling back to fixture ${fallbackFixture}.`
    );
    await ensureFileReadable(fallbackFixture);
    const candles = parseFixture(await readFile(fallbackFixture, "utf8"));
    console.log(`Loaded ${candles.length} candles from fixture ${fallbackFixture}`);
    return candles;
  }
}

/**
 * Build the optional cross-asset signal provider (CORE gate) from flags/config.
 * --signal-fixture <file> uses a local file; otherwise --signal SYMBOL (or
 * cfg.signalSymbol) fetches it. Best-effort: returns undefined if it can't be
 * loaded, so callers run without the gate rather than dying (same degradation
 * as the live engine).
 */
async function buildSignalProvider(
  flags: Map<string, string>,
  cfg: BotConfig,
  count: number
): Promise<ExternalContextProvider | undefined> {
  const signalSymbol = (flags.get("signal") ?? cfg.signalSymbol ?? "").toUpperCase();
  if (flags.get("signal-fixture")) {
    const sigCandles = parseFixture(await readFile(flags.get("signal-fixture")!, "utf8"));
    console.log(`Loaded ${sigCandles.length} signal candles (${signalSymbol || "signal"})`);
    return alignedSignalProvider(signalSymbol || "SIGNAL", sigCandles);
  }
  if (signalSymbol && !flags.get("fixture")) {
    try {
      const sigCandles = await loadCandles(flags, "signal-fixture", signalSymbol, cfg.interval, count);
      return alignedSignalProvider(signalSymbol, sigCandles);
    } catch (err) {
      console.warn(
        `Signal feed ${signalSymbol} unavailable (${err instanceof Error ? err.message : String(err)}). ` +
          `Running without the CORE gate.`
      );
    }
  }
  return undefined;
}

export async function cmdBacktest(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const strategyName = flags.get("strategy") ?? cfg.strategy;
  const strategy = createStrategy(strategyName);
  const symbol = (flags.get("symbol") ?? cfg.symbols[0] ?? "BTCUSDT").toUpperCase();
  const count = Number(flags.get("candles") ?? 5000);
  // Evaluate every bar by default: event-driven strategies (spike-fade) fire
  // rarely and a coarse stride would skip right past the spikes. Note that
  // taken trades can therefore overlap in time; the live engine enforces one
  // open round per symbol, so live frequency will be lower than backtest.
  const stride = Number(flags.get("stride") ?? 1);

  const candles = await loadCandles(flags, "fixture", symbol, cfg.interval, count, cfg.fallbackFixturePath);
  const externalProvider = await buildSignalProvider(flags, cfg, count);

  const { summary, trades } = runBacktest(
    strategy,
    candles,
    {
      symbol,
      timeframeMin: cfg.timeframeMin,
      windowBars: cfg.windowBars,
      confidenceFloor: cfg.confidenceFloor,
      stride,
      payout: cfg.payout,
      noOverlap: flags.has("no-overlap"),
      side: resolveSide(flags, cfg),
    },
    externalProvider
  );
  console.log("\n" + formatBacktest(summary, trades));
}

/**
 * Sweep the strategy across several PRDT expiry windows on the SAME data, so
 * you can see which window pays best under honest no-lookahead entries — the
 * arbiter for the profiler's idealized per-regime view. `--windows 5,10,15,30`.
 */
export async function cmdSweep(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const strategy = createStrategy(flags.get("strategy") ?? cfg.strategy);
  const symbol = (flags.get("symbol") ?? cfg.symbols[0] ?? "BTCUSDT").toUpperCase();
  const count = Number(flags.get("candles") ?? 20000);
  const stride = Number(flags.get("stride") ?? 1);
  const windows = (flags.get("windows") ?? "5,10,15,20,30")
    .split(",")
    .map((w) => Number(w.trim()))
    .filter((w) => Number.isFinite(w) && w > 0);

  const candles = await loadCandles(flags, "fixture", symbol, cfg.interval, count, cfg.fallbackFixturePath);
  const externalProvider = await buildSignalProvider(flags, cfg, count);

  const rows = windows.map((win) => {
    const { summary } = runBacktest(
      strategy,
      candles,
      {
        symbol,
        timeframeMin: win,
        windowBars: win, // interval is 1m, so windowBars == minutes
        confidenceFloor: cfg.confidenceFloor,
        stride,
        payout: cfg.payout,
        noOverlap: flags.has("no-overlap"),
        side: resolveSide(flags, cfg),
      },
      externalProvider
    );
    return { win, summary };
  });

  const be = rows[0]?.summary.breakevenWinRate ?? 1 / cfg.payout;
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  const lines = [
    "══════════ Expiry sweep ══════════",
    `strategy ${strategy.name} · ${symbol} · payout ${cfg.payout}x · breakeven ${pct(be)}`,
    `floor ${cfg.confidenceFloor} · ${candles.length} candles`,
    "",
    "  expiry   taken   winRate   ROI/trade   netPnL   edge-vs-BE",
    ...rows.map((r) => {
      const s = r.summary;
      const edge = s.winRate - s.breakevenWinRate;
      return (
        `  ${String(r.win).padStart(4)}m  ${String(s.taken).padStart(6)}   ${pct(s.winRate).padStart(6)}   ` +
        `${pct(s.roiPerTrade).padStart(8)}   ${s.netPnlUnits.toFixed(1).padStart(7)}   ` +
        `${(edge >= 0 ? "+" : "") + pct(edge)}`
      );
    }),
    "",
    "Pick the window with the best ROI/trade at a taken-count big enough to trust",
    "(aim for 50+ taken). Higher winRate at tiny taken-count is likely noise.",
    "═══════════════════════════════════",
  ];
  console.log("\n" + lines.join("\n"));
}

async function cmdProfile(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const symbol = (flags.get("symbol") ?? cfg.symbols[0] ?? "BTCUSDT").toUpperCase();
  const count = Number(flags.get("candles") ?? 20000);
  const minSpikeZ = Number(flags.get("min-z") ?? 2.0);

  const candles = await loadCandles(flags, "fixture", symbol, cfg.interval, count);
  const obs = detectAndProfile(candles, { minSpikeZ });
  console.log("\n" + formatProfile(obs, { minSpikeZ }));
}

async function cmdRun(): Promise<void> {
  const cfg = loadConfig();
  const strategy = createStrategy(cfg.strategy);
  const dispatcher = buildDispatcher(cfg);
  const executor = buildExecutor(cfg);
  const journal = new JsonlJournal(cfg.journalPath);
  const bfProvider = makeBrokerForceProvider(cfg);

  const engine = new LiveEngine(cfg, strategy, dispatcher, executor, journal, bfProvider);
  const shutdown = () => {
    console.log("\n[live] shutting down…");
    engine.stop();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await engine.start();
}

async function cmdWatch(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const dispatcher = buildDispatcher(cfg);
  const watcher = new CoreBottomWatcher(watchConfigFromEnv(cfg), dispatcher, cfg.timeframeMin);
  // --once: a single evaluation against the persisted latch, then exit — the
  // mode the scheduled GitHub Actions workflow runs.
  if (flags.get("once") === "true") {
    await watcher.runOnce();
    return;
  }
  const shutdown = () => {
    console.log("\n[watch] shutting down…");
    watcher.stop();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await watcher.start();
}

async function cmdCheck(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const symbol = (flags.get("symbol") ?? cfg.symbols[0] ?? "BTCUSDT").toUpperCase();
  const side = ((flags.get("side") ?? "").toUpperCase() === "UP"
    ? "UP"
    : (flags.get("side") ?? "").toUpperCase() === "DOWN"
      ? "DOWN"
      : undefined) as "UP" | "DOWN" | undefined;

  const candles = await fetchKlines({ symbol, interval: cfg.interval, limit: 200 });
  const result = evaluateEntry(candles, {}, symbol);
  console.log(
    `\n══════════ Entry check · ${symbol} ══════════\n` +
      result.message +
      (side ? `\n\nYour intended ${side}: ${verdictForSide(result, side)}` : "") +
      "\n═══════════════════════════════════════════"
  );
}

async function cmdRegime(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const dispatcher = buildDispatcher(cfg);
  const monitor = new RegimeMonitor(regimeConfigFromEnv(cfg), cfg, dispatcher, cfg.timeframeMin);
  // --once: a single evaluation against the persisted snapshot, then exit. This
  // is the mode the scheduled GitHub Actions workflow runs.
  if (flags.get("once") === "true") {
    await monitor.runOnce();
    return;
  }
  const shutdown = () => {
    console.log("\n[regime] shutting down…");
    monitor.stop();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await monitor.start();
}

async function cmdTrack(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const dispatcher = buildDispatcher(cfg);

  // Flags override env (TRACK_*), so the same command serves ad-hoc runs and the
  // scheduled workflow (which sets the fill via env).
  const envOr = (flag: string, env: string) => flags.get(flag) ?? process.env[env];
  const symbol = (envOr("symbol", "TRACK_SYMBOL") ?? cfg.symbols[0] ?? "BTCUSDT").toUpperCase();
  const sideRaw = (envOr("side", "TRACK_SIDE") ?? "short").toLowerCase();
  const side: Side = sideRaw === "long" || sideRaw === "buy" || sideRaw === "up" ? "long" : "short";
  const entry = Number(envOr("entry", "TRACK_ENTRY"));
  const timeRaw = envOr("time", "TRACK_ENTRY_TIME") ?? "";
  const entryTime = Date.parse(timeRaw);
  const days = Number(envOr("days", "TRACK_DAYS") ?? 7);
  const bandPct = Number(envOr("band", "TRACK_BAND_PCT") ?? 0.005);

  // Scheduled cron with no experiment armed yet: no-op cleanly instead of failing.
  const runningOnce = flags.get("once") === "true" || flags.get("alert") === "true";
  if (runningOnce && (!Number.isFinite(entry) || entry <= 0 || !Number.isFinite(entryTime))) {
    console.log("[track] not configured — set TRACK_ENTRY and TRACK_ENTRY_TIME (repo Variables) to arm. Skipping.");
    return;
  }
  if (!Number.isFinite(entry) || entry <= 0) throw new Error("track: --entry <price> is required (a positive number)");
  if (!Number.isFinite(entryTime)) throw new Error("track: --time <UTC ISO, e.g. 2026-07-25T12:00:00Z> is required");

  const now = Date.now();
  const hoursSinceEntry = Math.max(0, Math.ceil((now - entryTime) / 3_600_000));
  const baselineBars = 60 * 24; // 60 days of 1h bars for the control + volume profile
  const history = await fetchHistory({
    symbol,
    interval: "1h",
    count: Math.min(2400, hoursSinceEntry + baselineBars + 2),
  });

  const windowEnd = entryTime + days * 24 * 3_600_000; // cap the test at the pre-declared length
  const pre = history.filter((c) => c.openTime < entryTime); // strictly before the fill
  const forward = history.filter((c) => c.openTime >= entryTime && c.openTime <= windowEnd);
  const last = forward[forward.length - 1] ?? pre[pre.length - 1];
  const price = last?.close ?? 0;

  if (forward.length === 0) {
    const msg = `No bars since your ${entryTime ? new Date(entryTime).toISOString() : "entry"} fill yet — nothing to measure. Re-run once the hour closes.`;
    await emitTrack(dispatcher, flags, symbol, side, msg);
    return;
  }

  // Forward stats (the trade, so far).
  const adverse = adverseFraction(forward, entry, side);
  const { maePct, mfePct } = excursions(forward, entry, side);
  const touches = bandTouches(forward, entry, bandPct);
  const adverseNow = isAdverse(price, entry, side);

  // Control: how would a RANDOM same-side entry over the SAME elapsed length have
  // fared? Measured on the pre-entry history so it's a true out-of-sample base rate.
  const w = forward.length;
  const baseline = baselineAdverse(pre, w, side, 6);
  const baseMean = mean(baseline);
  const pct = percentileRank(baseline, adverse);

  // POC: did you enter AT the pre-existing magnet? (If so, revisits aren't personal.)
  const { pocPrice } = volumeProfile(pre, 60);
  const pocDist = distanceToPocPct(pre, entry, 60);

  const pctStr = (x: number) => `${(x * 100).toFixed(1)}%`;
  const dayFrac = (w / 24).toFixed(1);
  const edgePp = (adverse - baseMean) * 100;
  const verdict =
    baseline.length < 20
      ? "not enough history for a control read yet"
      : pct >= 0.85
        ? "UNUSUAL — spent more time against you than ~85%+ of random entries. Your timing, not the market."
        : pct <= 0.15
          ? "unusually FAVORABLE vs random — the opposite of pinned."
          : "within the normal range — indistinguishable from a random entry (no pin, no curse).";

  const lines = [
    `📈 Entry autopsy · ${symbol} ${side.toUpperCase()} @ ${entry}`,
    `Elapsed: ${dayFrac}d (${w} × 1h bars) · price now ${price} (${adverseNow ? "AGAINST you" : "in your favor"})`,
    `Time against you: ${pctStr(adverse)}  vs random-entry baseline ${pctStr(baseMean)} (${edgePp >= 0 ? "+" : ""}${edgePp.toFixed(0)}pp, ${pctStr(pct)} pctile)`,
    `Max adverse move: ${pctStr(maePct)} · max favorable: ${pctStr(mfePct)}`,
    `Touches of your level (±${pctStr(bandPct)}): ${touches}`,
    `Pre-entry POC (real magnet): ${pocPrice.toPrecision(6)} · your entry is ${pctStr(pocDist)} from it`,
    `→ ${verdict}`,
  ];
  await emitTrack(dispatcher, flags, symbol, side, lines.join("\n"));
}

/** Print to console, or (with --alert/--once) push through the dispatcher as an
 *  info alert — the mode the scheduled daily workflow runs. */
async function emitTrack(
  dispatcher: AlertDispatcher,
  flags: Map<string, string>,
  symbol: string,
  side: Side,
  body: string
): Promise<void> {
  if (flags.get("alert") === "true" || flags.get("once") === "true") {
    await dispatcher.dispatch({
      symbol,
      timeframeMin: 0,
      direction: side === "short" ? "DOWN" : "UP",
      confidence: 0,
      entryPrice: 0,
      reason: body,
      strategy: "entry-autopsy",
      live: false,
      ts: Date.now(),
      kind: "info",
    });
  } else {
    console.log("\n" + body + "\n");
  }
}

function positionSpecFrom(flags: Map<string, string>): PositionSpec {
  // Blank settings (a blank or deleted repo variable arrives as "") fall back to defaults.
  const envOr = (flag: string, env: string) => setting(flags.get(flag) ?? process.env[env]);
  const symbol = (envOr("symbol", "POS_SYMBOL") ?? "BTCUSDT").toUpperCase();
  const sideRaw = (envOr("side", "POS_SIDE") ?? "short").toLowerCase();
  const side: PosSide = sideRaw === "long" || sideRaw === "buy" || sideRaw === "up" ? "long" : "short";
  const entry = Number(envOr("entry", "POS_ENTRY"));
  const stop = Number(envOr("stop", "POS_STOP"));
  const limits = (envOr("limits", "POS_LIMITS") ?? "")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  const proximity = numSetting(envOr("proximity", "POS_PROXIMITY"), 0.005);
  const proximityPct = proximity > 0 ? proximity : 0.005;

  if (!Number.isFinite(entry) || entry <= 0) throw new Error("poswatch: --entry <price> is required (a positive number)");
  if (!Number.isFinite(stop) || stop <= 0) throw new Error("poswatch: --stop <price> is required (a positive number)");
  return { symbol, side, entry, limits, stop, proximityPct };
}

async function cmdPosWatch(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const dispatcher = buildDispatcher(cfg);

  // Scheduled cron with no position configured yet: no-op cleanly (exit 0) so an
  // unarmed watcher doesn't fail the job and email you. Manual runs still error.
  if (flags.get("once") === "true") {
    const val = (flag: string, env: string) => numSetting(flags.get(flag) ?? process.env[env], NaN);
    const missing: string[] = [];
    if (!(val("entry", "POS_ENTRY") > 0)) missing.push("POS_ENTRY");
    if (!(val("stop", "POS_STOP") > 0)) missing.push("POS_STOP");
    if (missing.length > 0) {
      console.log(`[poswatch] not configured — set ${missing.join(", ")} (repo Variables) to arm. Skipping.`);
      return;
    }
  }

  const spec = positionSpecFrom(flags);

  // Profit give-back guard: keys off your BLENDED breakeven (defaults to entry).
  // --profit is a % favorable move that arms it (0.25 => a 0.25% move in your
  // favor); --giveback is the fraction of the peak surrendered that fires it.
  // Blank = unset: breakeven falls back to your entry, the guard to 0.25% / half the peak.
  const envOrP = (flag: string, env: string) => setting(flags.get(flag) ?? process.env[env]);
  const be = numSetting(envOrP("breakeven", "POS_BREAKEVEN"), spec.entry);
  const breakeven = be > 0 ? be : spec.entry;
  const arm = numSetting(envOrP("profit", "POS_PROFIT_TARGET"), 0.25);
  const giveback = numSetting(envOrP("giveback", "POS_GIVEBACK"), 0.5);
  const guardParams: ProfitGuardParams = {
    armPct: (arm > 0 ? arm : 0.25) / 100,
    givebackFrac: giveback > 0 && giveback <= 1 ? giveback : 0.5,
  };

  const emit = (body: string) =>
    dispatcher.dispatch({
      symbol: spec.symbol,
      timeframeMin: 0,
      direction: spec.side === "short" ? "DOWN" : "UP",
      confidence: 0,
      entryPrice: spec.entry,
      reason: body,
      strategy: "position-watch",
      live: false,
      ts: Date.now(),
      kind: "info",
    });

  // --test: send a canned sample so you can confirm the ping lands on your phone.
  // No feed call, so it works even where the exchange APIs are blocked.
  if (flags.get("test") === "true") {
    const channels = dispatcher.channelNames;
    console.log(`\n[poswatch] active alert channels: [${channels.join(", ")}]`);
    if (!channels.includes("telegram")) {
      console.log(
        "[poswatch] ⚠️  Telegram is NOT configured — this will only print here, not reach your phone.\n" +
          "           Add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to apps/prdt-bot/.env, then re-run.\n" +
          "           (Token: DM @BotFather → /newbot. Chat id: DM @userinfobot. Then open your bot and tap Start.)"
      );
    } else {
      console.log("[poswatch] Telegram configured ✓ — a copy of the message below should hit your phone.");
    }
    await emit(sampleBody(spec));
    return;
  }

  const interval = (flags.get("interval") ?? "15m") as Interval;

  // --once: single evaluation against a persisted per-level latch, then exit —
  // the mode the scheduled workflow runs. The latch means the cron fires when a
  // level FIRST comes into play and stays quiet while price sits there, but a
  // different level entering the zone (e.g. later the stop) still alerts.
  if (flags.get("once") === "true") {
    const statePath = flags.get("state") ?? process.env.POS_STATE_PATH ?? "./data/poswatch-state.json";
    const candles = await fetchKlines({ symbol: spec.symbol, interval, limit: 60 });
    const st = loadPosState(statePath);

    const res = evaluatePosition(candles, spec, 3);
    const guard = evaluateProfitGuard(candles, breakeven, spec.side, st.guard, 3, guardParams, spec.symbol);

    // Combined per-label latch: approach levels heading toward, plus a synthetic
    // "profit-guard" label when the give-back fires. Alert only on NEW labels.
    const active = [
      ...res.hits.filter((h) => h.heading === "toward").map((h) => h.label),
      ...(guard.fired ? ["profit-guard"] : []),
    ];
    const isNew = (l: string) => !st.latched.includes(l);
    if (res.hits.some((h) => h.heading === "toward" && isNew(h.label))) await emit(res.body);
    if (guard.fired && isNew("profit-guard")) await emit(guard.body);
    if (active.every((l) => !isNew(l))) {
      console.log(`[poswatch] no new event · active=[${active.join(",")}] · price ${res.price} · profit ${(guard.profitPct * 100).toFixed(2)}%`);
    }
    savePosState(statePath, { latched: active, guard: guard.state });
    return;
  }

  // Live loop with a per-level latch so it doesn't re-fire while price sits in a
  // band; resets when the trigger clears.
  const pollSeconds = Number(flags.get("poll") ?? 60);
  let running = true;
  let latched = false; // zone-approach latch
  let guardLatched = false; // profit give-back latch
  let guardState: ProfitGuardState | null = null; // carries the running peak
  const shutdown = () => {
    console.log("\n[poswatch] shutting down…");
    running = false;
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  console.log(
    `[poswatch] up · ${spec.symbol} ${spec.side.toUpperCase()} @ ${spec.entry} · breakeven ${breakeven} · ` +
      `limits [${spec.limits.join(",")}] · stop ${spec.stop} · profit-guard +${guardParams.armPct * 100}% · ` +
      `alerts=[${dispatcher.channelNames.join(",")}]`
  );
  while (running) {
    try {
      const candles = await fetchKlines({ symbol: spec.symbol, interval, limit: 60 });
      const res = evaluatePosition(candles, spec, 3);
      const guard = evaluateProfitGuard(candles, breakeven, spec.side, guardState, 3, guardParams, spec.symbol);
      guardState = guard.state;

      if (res.triggered && !latched) {
        latched = true;
        await emit(res.body);
      } else if (!res.triggered && latched) {
        latched = false; // zone cleared — re-arm
      }

      if (guard.fired && !guardLatched) {
        guardLatched = true;
        await emit(guard.body);
      } else if (!guard.fired && guardLatched) {
        guardLatched = false; // pivot passed — re-arm
      }

      if (!res.triggered && !guard.fired) {
        console.log(`[poswatch] quiet · price ${res.price} · profit ${(guard.profitPct * 100).toFixed(2)}% (peak ${(guard.peakPct * 100).toFixed(2)}%)`);
      }
    } catch (err) {
      console.error("[poswatch] tick failed:", (err as Error).message);
    }
    for (let i = 0; i < pollSeconds && running; i++) await new Promise((r) => setTimeout(r, 1000));
  }
}

async function cmdVprofile(flags: Map<string, string>): Promise<void> {
  const symbol = (flags.get("symbol") ?? "BTCUSDT").toUpperCase();
  const top = Math.max(1, Math.min(6, Number(flags.get("top") ?? 3)));
  // Each timeframe with a lookback that gives a meaningful profile without
  // paging forever: 15m ≈ 5 days, 4h ≈ 80 days, 1d ≈ 1.5 years.
  const tfs: { key: string; interval: Interval; count: number }[] = [
    { key: "15m", interval: "15m", count: 480 },
    { key: "4h", interval: "4h", count: 480 },
    { key: "1d", interval: "1d", count: 540 },
  ];

  const out: Record<string, unknown> = { symbol, generated: new Date().toISOString(), timeframes: {} };
  let price = 0;
  console.log(`\n═══════ Volume profile · ${symbol} ═══════`);
  for (const tf of tfs) {
    const candles = await fetchHistory({ symbol, interval: tf.interval, count: tf.count });
    price = candles[candles.length - 1]?.close ?? price;
    const nodes = topVolumeNodes(candles, 120, top, 0.015);
    const lo = Math.min(...candles.map((c) => c.low));
    const hi = Math.max(...candles.map((c) => c.high));
    (out.timeframes as Record<string, unknown>)[tf.key] = {
      bars: candles.length,
      low: lo,
      high: hi,
      nodes: nodes.map((n) => ({ price: Number(n.price.toFixed(2)), share: Number((n.share * 100).toFixed(1)) })),
    };
    console.log(
      `\n${tf.key} (${candles.length} bars, ${lo.toFixed(0)}–${hi.toFixed(0)}):\n` +
        nodes.map((n, i) => `  ${i + 1}. ${n.price.toFixed(2)}  (${(n.share * 100).toFixed(1)}% of volume)`).join("\n")
    );
  }
  (out as Record<string, unknown>).price = Number(price.toFixed(2));
  console.log(`\ncurrent price: ${price.toFixed(2)}`);
  // Machine-readable block to paste back for rendering.
  console.log("\n----- COPY BELOW (JSON) -----");
  console.log(JSON.stringify(out));
  console.log("----- COPY ABOVE -----\n");
}

/**
 * Fade backtest: the lead asset (CORE) and a major just moved together over
 * `--window` minutes → bet the major reverts over the next `--hold` minutes.
 */
async function cmdFade(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const lead = (flags.get("lead") ?? cfg.signalSymbol ?? "COREUSDT").toUpperCase();
  const targets = (flags.get("target") ?? "BTCUSDT,ETHUSDT").toUpperCase().split(",").filter((x) => x.length > 0);
  const interval = (flags.get("bar") ?? "5m") as Interval;
  const barMin = intervalMs(interval) / 60_000;
  const days = Number(flags.get("days") ?? 180);
  const skipDays = Number(flags.get("skip-days") ?? 0);
  const count = Math.ceil((days * 1440) / barMin);
  const bars = (min: number): number => Math.max(1, Math.round(min / barMin));
  const side = (flags.get("side") ?? DEFAULT_FADE_PARAMS.side).toLowerCase();
  if (side !== "dump" && side !== "pump" && side !== "both") throw new Error(`--side must be dump, pump or both, got "${side}"`);
  const params: FadeParams = {
    windowBars: bars(Number(flags.get("window") ?? 30)),
    holdBars: bars(Number(flags.get("hold") ?? 30)),
    leadMovePct: Number(flags.get("lead-move") ?? DEFAULT_FADE_PARAMS.leadMovePct * 100) / 100,
    ownMovePct: Number(flags.get("own-move") ?? DEFAULT_FADE_PARAMS.ownMovePct * 100) / 100,
    side: side as FadeSide,
    // --invert-lead = the lead confirms by moving AGAINST the target (a dollar index).
    ...(flags.get("invert-lead") === "true" ? { invertLead: true } : {}),
  };
  const breakeven = 1 / cfg.payout;

  const end = Date.now() - skipDays * 86_400_000;
  console.error(`[fade] fetching ${count} × ${interval} bars each for ${[lead, ...targets].join(", ")}…`);
  // Sequential: three 500-day pulls in parallel trip the exchange rate limit.
  const series: Awaited<ReturnType<typeof fetchHistory>>[] = [];
  for (const symbol of [lead, ...targets]) series.push(await fetchHistory({ symbol, interval, count, endTime: end }));
  const [leadCandles, ...targetCandles] = series;

  // Sensitivity: an edge that only shows at one hand-picked threshold or hold
  // is a fitted number, not an edge.
  const leadMoves = (flags.get("sweep") ?? "1,1.25,1.5,2,2.5").split(",").map(Number).filter((x) => x > 0);
  const holds = (flags.get("hold-sweep") ?? "15,30,35,45,60").split(",").map(Number).filter((x) => x > 0);
  const cell = (b: { n: number; winRate: number; wilsonLow: number }): string =>
    b.n === 0 ? "—".padStart(28) : `${(b.winRate * 100).toFixed(1)}% (n=${b.n}, floor ${(b.wilsonLow * 100).toFixed(1)}%)`.padStart(28);
  const results = targets.map((target, k) => {
    const candles = targetCandles[k]!;
    const report = analyzeFade(leadCandles!, candles, params);
    console.log("\n" + formatFade(report, { lead, target, barMin, breakeven }));
    const byLeadMove = leadMoves.map((movePct) => ({ movePct, all: analyzeFade(leadCandles!, candles, { ...params, leadMovePct: movePct / 100 }).all }));
    const byHold = holds.map((holdMin) => ({ holdMin, all: analyzeFade(leadCandles!, candles, { ...params, holdBars: bars(holdMin) }).all }));
    console.log(
      `\n${target} by ${lead} move size (breakeven ${(breakeven * 100).toFixed(1)}%)\n` +
        byLeadMove.map((s) => `  ${`≥ ${s.movePct}%`.padEnd(10)}${cell(s.all)}`).join("\n") +
        `\n\n${target} by hold time\n` +
        byHold.map((s) => `  ${`${s.holdMin}m`.padEnd(10)}${cell(s.all)}`).join("\n") +
        "\n"
    );
    return { target, report, byLeadMove, byHold };
  });

  if (flags.get("json") === "true") {
    console.log("----- COPY BELOW (JSON) -----");
    console.log(JSON.stringify({ lead, barMin, days, skipDays, breakeven, generated: new Date(end).toISOString(), results }));
    console.log("----- COPY ABOVE -----\n");
  }
}

/**
 * Live fade alerts: pings Telegram when CORE and BTC/ETH have dumped together
 * (the `fade` backtest's setup). Never trades. `--report` scores past alerts.
 */
async function cmdFadeWatch(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const dispatcher = buildDispatcher(cfg);
  const breakeven = 1 / cfg.payout;
  const watchCfg = fadeWatchConfigFromEnv({ lead: (flags.get("lead") ?? cfg.signalSymbol ?? "COREUSDT").toUpperCase(), breakeven });
  const target = flags.get("target");
  if (target !== undefined) watchCfg.targets = target.toUpperCase().split(",").filter((x) => x.length > 0);
  const maxLate = flags.get("max-late");
  if (maxLate !== undefined) watchCfg.maxLateSec = Number(maxLate);

  // --test: canned ping, no feed call — proves Telegram delivery.
  if (flags.get("test") === "true") {
    await dispatcher.dispatch({
      symbol: watchCfg.targets[0] ?? "BTCUSDT",
      timeframeMin: 30,
      direction: "UP",
      confidence: 0.56,
      entryPrice: 0,
      // Mirrors a quiet-mode near-low alert, so the test shows what a real call looks like.
      reason:
        "🧪 TEST — nothing is live, don't bet on this.\n" +
        "Enter now · settles ~14:35 UTC (sent 4s after the close).\n" +
        "CORE −2.1% and BTC −0.6% in 30 min, near the 24h low — won 56% in testing.",
      strategy: "fade-watch",
      live: false,
      ts: Date.now(),
    });
    return;
  }

  // --report: how have the live alerts actually done?
  if (flags.get("report") === "true") {
    const calls = new FadeJournal(watchCfg.journalPath ?? "./data/fade-journal.jsonl").readAll();
    // Last 1m candle that closed at or before the settle time.
    const priceAtSettle = async (symbol: string, ts: number): Promise<number | null> => {
      const page = await fetchKlines({ symbol, interval: "1m", limit: 3, endTime: ts });
      const done = page.filter((c) => c.closeTime < ts);
      return done[done.length - 1]?.close ?? null;
    };
    const score = await scoreFadeCalls(calls, Date.now(), priceAtSettle);
    const p = (x: number): string => `${(x * 100).toFixed(1)}%`;
    console.log(`\n═══════ Fade alerts — live record ═══════`);
    {
      const d = snapshotSummary(process.env.DERIBIT_LOG_PATH ?? "./data/deribit-oi.jsonl");
      if (d.n > 0) console.log(`Deribit option snapshots (for the pin test): ${d.n} since ${new Date(d.first!).toISOString().slice(0, 16)}Z`);
    }
    {
      const k = process.env.SUBSCRIBER_KEY?.trim();
      if (k) {
        try {
          const n = new SubscriberStore(process.env.FADE_SUBSCRIBERS_PATH ?? "./data/fade-subscribers.enc.json", k).list().length;
          console.log(`direct-message subscribers: ${n} (besides you)`);
        } catch (err) {
          console.log(`direct-message subscribers: unreadable — ${(err as Error).message}`);
        }
      }
    }
    console.log(`${calls.length} alerts · ${score.settled} settled · ${score.pending} pending · breakeven ${p(breakeven)}`);
    if (score.settled > 0) {
      console.log(`win rate ${p(score.winRate)} (95% floor ${p(score.wilsonLow)}) — scored from the price at the alert, flat = loss`);
      for (const [sym, s] of Object.entries(score.bySymbol)) console.log(`  ${sym.padEnd(10)} n=${s.n}  win ${p(s.wins / s.n)}`);
      const late = calls.reduce((a, c) => a + c.lateSec, 0) / calls.length;
      console.log(`average alert delay ${late.toFixed(0)}s after the 5m close`);
      if (score.settled < 50) console.log(`Fewer than 50 settled calls: too few to compare with the backtest yet.`);
      // The NY open caution: is the window still the weak spot live?
      const nyGroup = (inWin: boolean) => {
        const g = calls.filter((c) => score.byCall[callKey(c)] !== undefined && inNyOpenWindow(c.ts) === inWin);
        return { n: g.length, w: g.filter((c) => score.byCall[callKey(c)]).length };
      };
      const nyIn = nyGroup(true), nyOut = nyGroup(false);
      console.log(
        `NY open 09:00–10:30 ET: ${nyIn.n > 0 ? `${p(nyIn.w / nyIn.n)} (n=${nyIn.n})` : "no calls yet"} vs other times ${nyOut.n > 0 ? `${p(nyOut.w / nyOut.n)} (n=${nyOut.n})` : "—"} · backtest 52.7% vs 57.1%`
      );
    }
    // What you reported back by replying to the alerts in Telegram.
    const answers = latestOutcomes(new FadeOutcomeLog(watchCfg.outcomesPath ?? "./data/fade-outcomes.jsonl").readAll());
    // No reply 2h after a call settled = you didn't take it (a later reply still wins).
    const filled = withAutoMissed(calls, answers, Date.now(), watchCfg.autoMissAfterMin);
    const mine = yourRecord(calls, filled.answers, filled.auto);
    if (calls.length > 0) {
      console.log(`\n${formatRecord(mine)}${mine.unanswered > 0 ? ` · ${mine.unanswered} still open for a reply` : ""}`);
      const disagree = calls.filter((c) => {
        const said = answers.get(callKey(c));
        const price = score.byCall[callKey(c)];
        return (said === "won" || said === "lost") && price !== undefined && (said === "won") !== price;
      });
      if (disagree.length > 0) {
        console.log(`${disagree.length} of your answers differ from the price-scored result (late entry or a different strike):`);
        for (const c of disagree) console.log(`  ${c.symbol} ${c.bet} ${new Date(c.ts).toISOString().slice(0, 16)}Z  you: ${answers.get(callKey(c))}  price: ${score.byCall[callKey(c)] ? "won" : "lost"}`);
      }
    }
    // How the settled calls played out, from the post-settle reviews.
    const reviews = new FadeReviewLog(watchCfg.reviewsPath ?? "./data/fade-reviews.jsonl").readAll();
    if (reviews.length > 0) {
      console.log(`\nHow the ${reviews.length} reviewed calls played out (backtest blowout rate ~5%):`);
      for (const g of GRADES) {
        const n = reviews.filter((r) => r.grade === g).length;
        if (n > 0) console.log(`  ${GRADE_LABEL[g].padEnd(30)} ${String(n).padStart(4)}  ${p(n / reviews.length).padStart(6)}`);
      }
      const recent = reviews.slice(-10).filter((r) => r.grade === "blowout").length;
      if (recent >= 3) console.log(`⚠ ${recent} of the last ${Math.min(10, reviews.length)} calls were blowouts — far above the backtest's ~1 in 20.`);
    }
    // Shadow rules: logged and scored like real calls, never alerted.
    const shadowCalls = new FadeJournal(watchCfg.shadowJournalPath ?? "./data/fade-shadow.jsonl").readAll();
    // Quiet unless asked for: `fadewatch --report --shadow`.
    for (const rule of flags.get("shadow") === "true" ? watchCfg.shadowRules : []) {
      const mine = shadowCalls.filter((c) => c.rule === rule.id);
      const sc = await scoreFadeCalls(mine, Date.now(), priceAtSettle);
      console.log(`\nShadow · ${rule.label} (${rule.id}) — logged, not alerted`);
      console.log(`  ${mine.length} setups · ${sc.settled} settled · ${sc.pending} pending`);
      if (sc.settled > 0) console.log(`  win rate ${p(sc.winRate)} (95% floor ${p(sc.wilsonLow)}) vs ${p(breakeven)} breakeven`);
      for (const [sym, s] of Object.entries(sc.bySymbol)) {
        const bt = rule.backtest[sym];
        console.log(`  ${sym.padEnd(10)} n=${s.n}  win ${p(s.wins / s.n)}${bt === undefined ? "" : `  (backtest ${p(bt)})`}`);
      }
      console.log(sc.settled < 100 ? `  Judge it at 100+ settled setups; until then it's too few to tell from luck.` : sc.wilsonLow > breakeven ? `  The 95% floor is above breakeven: candidate to promote to a real alert.` : `  Not proven yet: the 95% floor is still below breakeven.`);
    }
    // Near the 24h low: is the stronger setup still stronger live?
    const nl = watchCfg.nearLow;
    if (nl !== undefined && nl.mode !== "off") {
      // In "only" mode the other calls are not sent but logged to the shadow journal.
      const held = new FadeJournal(watchCfg.shadowJournalPath ?? "./data/fade-shadow.jsonl").readAll().filter((c) => c.rule === SKIPPED_NOT_NEAR_LOW);
      const heldScore = await scoreFadeCalls(held, Date.now(), priceAtSettle);
      const won = (c: FadeCall): boolean | undefined => (c.rule === SKIPPED_NOT_NEAR_LOW ? heldScore.byCall : score.byCall)[callKey(c)];
      const settled = [...calls, ...held].filter((c) => won(c) !== undefined);
      const group = (f: (c: FadeCall) => boolean) => {
        const g = settled.filter(f);
        return { n: g.length, w: g.filter((c) => won(c)).length };
      };
      const low = group((c) => isNearLowCall(c) === true), rest = group((c) => isNearLowCall(c) === false), unknown = group((c) => isNearLowCall(c) === null);
      const top = group((c) => isTopOfRange(c.band));
      const line = (label: string, g: { n: number; w: number }, bt: number) =>
        `  ${label.padEnd(30)} n=${String(g.n).padStart(4)}  ${g.n > 0 ? `win ${p(g.w / g.n)} (95% floor ${p(wilsonLower(g.w, g.n))})` : "—"}  · backtest ${p(bt)}`;
      console.log(`\nNear the 24h low — ${nl.mode === "only" ? "only these are sent" : "tagged on alerts"}`);
      console.log(line(`near the 24h low`, low, nl.backtest.nearLow));
      console.log(line(`other fade calls${nl.mode === "only" ? " (not sent)" : ""}`, rest, nl.backtest.other));
      console.log(line(`  of which top of the 24h range`, top, TOP_OF_RANGE.backtest));
      if (unknown.n > 0) console.log(`  ${unknown.n} settled call(s) with no band reading (alerted before the filter, or not enough data)`);
      if (low.n < 100) console.log(`  Judge it at 100+ settled near-low calls (${low.n} so far); until then it's too few to tell from luck.`);
      else if (low.w / low.n > breakeven && (rest.n === 0 || low.w / low.n > rest.w / rest.n))
        console.log(`  Holding up: near-low calls are beating breakeven and the other calls.`);
      else console.log(`  Not holding up live: near-low calls aren't beating the rest the way the backtest did.`);
    }
    // Peeper 1.02: did the confirm symbol (MSTR) join the dump? Recorded, never filtered.
    const confirm = watchCfg.confirm;
    if (confirm !== null) {
      const settled = calls.filter((c) => score.byCall[callKey(c)] !== undefined);
      const group = (joined: boolean | null) => {
        const g = settled.filter((c) => confirmJoined(c, confirm.joinPct) === joined);
        const w = g.filter((c) => score.byCall[callKey(c)]).length;
        return { n: g.length, w };
      };
      const yes = group(true), no = group(false), unknown = group(null);
      const line = (label: string, g: { n: number; w: number }, bt: number) =>
        `  ${label.padEnd(30)} n=${String(g.n).padStart(4)}  ${g.n > 0 ? `win ${p(g.w / g.n)} (95% floor ${p(wilsonLower(g.w, g.n))})` : "—"}  · backtest ${p(bt)}`;
      const sym = confirm.symbol.replace(/USDT$/, "");
      console.log(`\nPeeper 1.02 · ${sym} confirm — recorded on each alert, never filters`);
      console.log(line(`${sym} joined (≥ ${(confirm.joinPct * 100).toFixed(1)}% same way)`, yes, confirm.backtest.joined));
      console.log(line(`${sym} didn't join`, no, confirm.backtest.didnt));
      if (unknown.n > 0) console.log(`  ${unknown.n} settled call(s) with no ${sym} reading (alerted before 1.02, or no data)`);
      const known = yes.n + no.n;
      if (known < 100) console.log(`  Judge it at 100+ settled calls with a reading (${known} so far); until then it's too few to tell from luck.`);
      else if (no.n > 0 && yes.n > 0 && no.w / no.n < breakeven && yes.w / yes.n > breakeven)
        console.log(`  Holding up: calls ${sym} didn't join are below breakeven — candidate to add a "skip" note to alerts.`);
      else console.log(`  Not holding up live: the split doesn't separate winners from losers the way the backtest did.`);
    }
    // Confidence ladder: where the bot stands, and how the dip sandwiches did.
    let stage: Stage = "skeptical";
    try {
      const st = JSON.parse(readFileSync(watchCfg.statePath ?? "./data/fadewatch-state.json", "utf8")) as { stage?: Stage; stageSince?: number };
      stage = st.stage ?? "skeptical";
    } catch {
      // no state yet: skeptical
    }
    const results = reviews.slice().sort((a, b) => a.alertTs - b.alertTs).map((r) => r.finalPct > 0);
    const reading = readStage(stage, results, watchCfg.confidence);
    console.log(`\nConfidence · ${stageLine(reading, watchCfg.confidence, watchCfg.sandwich.enabled)}`);
    const sws = new SandwichLog(watchCfg.sandwichesPath ?? "./data/fade-sandwiches.jsonl").readAll();
    if (sws.length > 0) {
      const scored: { rec: SandwichRecord; outcome: SandwichOutcome }[] = [];
      let open = 0;
      for (const rec of sws) {
        const settle = rec.settleAt + 60_000 <= Date.now() ? await priceAtSettle(rec.symbol, rec.settleAt) : null;
        if (settle === null) open++;
        else scored.push({ rec, outcome: sandwichOutcome(rec, settle) });
      }
      console.log(`Dip sandwiches (${(watchCfg.sandwich.dipPct * 100).toFixed(1)}% against within ${watchCfg.sandwich.withinMin}m): ${sws.length} setups · ${scored.length} settled · ${open} pending`);
      for (const line of summarizeSandwiches(scored, cfg.payout)) console.log(line);
      if (scored.length > 0 && scored.length < 30) console.log(`  Too few to judge yet (backtest: second bet wins 57–62%, both lose ~40%).`);
    }
    console.log("═══════════════════════════════════\n");
    return;
  }

  const { telegramBotToken, telegramChatId } = cfg.alerts;
  const inbox = telegramBotToken && telegramChatId ? new TelegramInbox(telegramBotToken, telegramChatId) : null;
  // The imbalance watch shares the process: its once-a-day callout runs alongside,
  // and its gap map explains any open call that starts going against you.
  const imbalanceOff = process.env.IMBALANCE_OFF === "1" || flags.get("no-imbalance") === "true";
  const imbalance = imbalanceOff ? null : new ImbalanceWatcher(imbalanceConfigFromEnv(), dispatcher);
  // Direct-message subscribers: on only with SUBSCRIBER_KEY (the file is encrypted with it).
  const subKey = process.env.SUBSCRIBER_KEY?.trim();
  let subscribers: SubscriberStore | null = null;
  if (inbox !== null && subKey) {
    try {
      subscribers = new SubscriberStore(process.env.FADE_SUBSCRIBERS_PATH ?? "./data/fade-subscribers.enc.json", subKey);
    } catch (err) {
      // Never let a bad key stop your own alerts: run owner-only and say why.
      console.error(`[fadewatch] direct-message subscribers OFF: ${(err as Error).message}`);
    }
  }
  console.log(`[fadewatch] direct-message subscribers: ${subscribers === null ? "off (set SUBSCRIBER_KEY to turn on)" : subscribers.list().length}`);
  const watcher = new FadeWatcher(watchCfg, dispatcher, undefined, inbox, imbalance, subscribers);
  // Hourly Deribit option-positioning snapshots for a later pin test. Logging only. DERIBIT_LOG=off stops it.
  if ((process.env.DERIBIT_LOG ?? "on").toLowerCase() !== "off" && flags.get("report") !== "true" && flags.get("review") !== "true") {
    const oi = new DeribitOiLogger(process.env.DERIBIT_LOG_PATH ?? "./data/deribit-oi.jsonl");
    watcher.addSideTask((now) => oi.maybeSnapshot(now));
    // A short daily note to the owner (~06:00 UTC, before the 08:00 expiry). DERIBIT_NOTE=off stops it.
    if ((process.env.DERIBIT_NOTE ?? "on").toLowerCase() !== "off") {
      const note = new DeribitDailyNote("./data/deribit-note.json", async (text) => {
        await dispatcher.dispatch({
          symbol: "BTCUSDT", timeframeMin: 0, direction: "UP", confidence: 0, entryPrice: 0,
          reason: text, strategy: "deribit-note", live: false, ts: Date.now(), kind: "info",
        });
      });
      watcher.addSideTask((now) => note.maybeSend(now, oi.latest));
    }
  }
  // The bot's command menu in Telegram. Best-effort: never blocks the watch.
  if (inbox !== null && flags.get("report") !== "true" && flags.get("review") !== "true") {
    await inbox
      .setCommands([
        { command: "start", description: "Get the fade alerts by direct message" },
        { command: "streak", description: "Current, best and average winning streaks" },
        { command: "stop", description: "Stop the alerts (your record is kept)" },
        { command: "purge", description: "Delete everything held about you" },
        { command: "help", description: "What this bot does and what it keeps" },
      ])
      .catch((err: Error) => console.error("[fadewatch] could not set the command menu:", err.message));
  }

  // --review: grade every settled call not reviewed yet, however old. Logs only, no messages.
  if (flags.get("review") === "true") {
    const n = await watcher.reviewSettled(Date.now(), { notify: false, maxAgeMs: Infinity });
    console.log(`[fadewatch] reviewed ${n} call(s). Run --report to see how they played out.`);
    return;
  }
  if (flags.get("once") === "true") {
    await watcher.runOnce();
    return;
  }
  const stopAll = () => {
    watcher.stop();
    imbalance?.stop();
  };
  process.on("SIGINT", stopAll);
  process.on("SIGTERM", stopAll);
  const forMin = flags.get("for") === undefined ? undefined : Number(flags.get("for"));
  // The daily imbalance callout runs in quiet mode too (still capped at one per
  // 24h); IMBALANCE_OFF=1 is the way to silence it.
  await Promise.all([watcher.start(forMin), imbalance?.start(forMin)]);
}

/** Imbalance callouts on their own: --status prints the live gap map, --once scans (24h cap applies). */
async function cmdImbalance(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const dispatcher = buildDispatcher(cfg);
  const icfg = imbalanceConfigFromEnv();
  const target = flags.get("target");
  if (target !== undefined) icfg.targets = target.toUpperCase().split(",").filter((x) => x.length > 0);
  if (flags.get("test") === "true") {
    await dispatcher.dispatch({
      symbol: icfg.targets[0] ?? "BTCUSDT", timeframeMin: 240, direction: "NONE", confidence: 0, entryPrice: 0,
      reason: "TEST — this is what an imbalance callout looks like. No imbalance is being called.",
      strategy: "imbalance", live: false, ts: Date.now(), kind: "info",
    });
    return;
  }
  const w = new ImbalanceWatcher(icfg, dispatcher);
  if (flags.get("status") === "true") {
    const now = Date.now();
    for (const symbol of icfg.targets) {
      const ctx = await w.context(symbol, now);
      if (ctx === null) continue;
      console.log(`\n═══ ${symbol} · price ${fmtPrice(ctx.price)} · 4h move ${(((ctx.price - ctx.price4hAgo) / ctx.price4hAgo) * 100).toFixed(2)}% · 4h ATR ${fmtPrice(ctx.atr4h)} ═══`);
      const open = ctx.states.filter((s) => !s.filled).sort((a, b) => Math.abs(a.near - ctx.price) - Math.abs(b.near - ctx.price));
      if (open.length === 0) console.log("no unfilled 4h / daily imbalances in range");
      for (const s of open.slice(0, 8)) {
        console.log(`  ${describeGap(s)} · ${s.fresh ? "fresh" : "partly filled"} · near ${fmtPrice(s.near)} → end ${fmtPrice(s.far)} · ${(((s.near - ctx.price) / ctx.price) * 100).toFixed(2)}% away`);
      }
      for (const tf of ["4h", "1d"] as const) console.log("  " + describeStats(ctx.stats[tf], symbol));
    }
    return;
  }
  const text = await w.scan(Date.now());
  console.log(text === null ? "[imbalance] nothing to call out (or the 24h cap is in force)" : `[imbalance] sent:\n${text}`);
}

/**
 * Pivot-follow backtest: the lead asset (CORE by default) prints a swing pivot,
 * wait `--wait` minutes, then hold BTC / ETH the same way for `--hold` minutes.
 */
async function cmdPivotFollow(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const lead = (flags.get("lead") ?? cfg.signalSymbol ?? "COREUSDT").toUpperCase();
  const follows = (flags.get("follow") ?? "BTCUSDT,ETHUSDT").toUpperCase().split(",").filter((x) => x.length > 0);
  const interval = (flags.get("bar") ?? "5m") as Interval;
  const barMin = intervalMs(interval) / 60_000;
  const days = Number(flags.get("days") ?? 60);
  const count = Math.ceil((days * 1440) / barMin);
  const bars = (min: number): number => Math.max(0, Math.round(min / barMin));
  const params: PivotFollowParams = {
    pivotStrength: Number(flags.get("pivot-strength") ?? DEFAULT_PIVOTFOLLOW_PARAMS.pivotStrength),
    delayBars: bars(Number(flags.get("wait") ?? 30)),
    holdBars: Math.max(1, bars(Number(flags.get("hold") ?? 35))),
  };
  // --dir down = pivot highs only, --dir up = pivot lows only.
  const only = (flags.get("dir") ?? "").toUpperCase();
  if (only === "UP" || only === "DOWN") params.only = only;
  else if (only !== "") throw new Error(`--dir must be "up" or "down", got "${flags.get("dir")}"`);
  // --session london|ny|asia = take entries only in that session.
  const sess = (flags.get("session") ?? "").toLowerCase();
  if (sess === "london") params.session = "London";
  else if (sess === "ny") params.session = "NY";
  else if (sess === "asia") params.session = "Asia";
  else if (sess !== "") throw new Error(`--session must be london, ny or asia, got "${flags.get("session")}"`);
  // --skip-days N = end the window N days ago, to test a period not yet looked at.
  const skipDays = Number(flags.get("skip-days") ?? 0);
  const breakeven = 1 / cfg.payout;

  const end = Date.now() - skipDays * 86_400_000;
  console.error(`[pivotfollow] fetching ${count} × ${interval} bars each for ${[lead, ...follows].join(", ")}…`);
  const [leadCandles, ...followCandles] = await Promise.all(
    [lead, ...follows].map((symbol) => fetchHistory({ symbol, interval, count, endTime: end }))
  );

  // Sensitivity: the same rule across wait times. An edge that only shows at
  // one hand-picked delay is a fitted number, not an edge.
  const waits = (flags.get("sweep") ?? "0,15,30,45,60").split(",").map(Number).filter((x) => x >= 0);
  const cell = (b: { n: number; winRate: number }): string =>
    b.n === 0 ? "—".padStart(16) : `${(b.winRate * 100).toFixed(1)}% (n=${b.n})`.padStart(16);
  const results = follows.map((follow, k) => {
    const candles = followCandles[k]!;
    const report = analyzePivotFollow(leadCandles!, candles, params);
    const first = candles[0]?.openTime;
    const last = candles[candles.length - 1]?.closeTime;
    const day = (t: number): string => new Date(t).toISOString().slice(0, 10);
    const period = first === undefined || last === undefined ? undefined : `period ${day(first)} → ${day(last)} (UTC)`;
    console.log("\n" + formatPivotFollow(report, { lead, follow, barMin, breakeven, ...(period === undefined ? {} : { period }) }));
    const sweep = waits.map((waitMin) => {
      const r = analyzePivotFollow(leadCandles!, candles, { ...params, delayBars: bars(waitMin) });
      return { waitMin, all: r.all, held: r.byFate.held, ownPivots: r.ownPivots };
    });
    console.log(
      `\n${follow} by wait time (win rate, breakeven ${(breakeven * 100).toFixed(1)}%)\n` +
        `  ${"wait".padEnd(8)}${"all".padStart(16)}${"pivot held".padStart(16)}${"own pivots".padStart(16)}\n` +
        sweep.map((s) => `  ${`${s.waitMin}m`.padEnd(8)}${cell(s.all)}${cell(s.held)}${cell(s.ownPivots)}`).join("\n") +
        "\n"
    );
    return { follow, report, sweep };
  });

  if (flags.get("json") === "true") {
    console.log("----- COPY BELOW (JSON) -----");
    console.log(JSON.stringify({ lead, barMin, days, skipDays, breakeven, generated: new Date(end).toISOString(), results }));
    console.log("----- COPY ABOVE -----\n");
  }
}

/**
 * Lead-lag backtest: does BTC settle the way a lead asset (CORE by default)
 * just moved, one window later — and does a fresh BTC pivot improve the odds?
 */
export async function cmdLeadLag(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const lead = (flags.get("lead") ?? cfg.signalSymbol ?? "COREUSDT").toUpperCase();
  const follow = (flags.get("follow") ?? "BTCUSDT").toUpperCase();
  const interval = (flags.get("bar") ?? "5m") as Interval;
  const barMin = intervalMs(interval) / 60_000;
  const days = Number(flags.get("days") ?? 60);
  const windowMin = Number(flags.get("window") ?? 30);
  const count = Math.ceil((days * 1440) / barMin);
  const params: LeadLagParams = {
    ...DEFAULT_LEADLAG_PARAMS,
    windowBars: Math.max(1, Math.round(windowMin / barMin)),
    minLeadPct: Number(flags.get("min-move") ?? DEFAULT_LEADLAG_PARAMS.minLeadPct * 100) / 100,
    pivotStrength: Number(flags.get("pivot-strength") ?? DEFAULT_LEADLAG_PARAMS.pivotStrength),
    pivotMaxAgeBars: Number(flags.get("pivot-age") ?? DEFAULT_LEADLAG_PARAMS.pivotMaxAgeBars),
    // --invert-lead = call the follower AGAINST the lead's move (a dollar index).
    ...(flags.get("invert-lead") === "true" ? { invertLead: true } : {}),
  };
  // --skip-days N = end the window N days ago, to test a period not yet looked at.
  const skipDays = Number(flags.get("skip-days") ?? 0);
  const breakeven = 1 / cfg.payout;

  const end = Date.now() - skipDays * 86_400_000;
  console.error(`[leadlag] fetching ${count} × ${interval} bars each for ${lead} and ${follow}…`);
  const [leadCandles, followCandles] = await Promise.all([
    fetchHistory({ symbol: lead, interval, count, endTime: end }),
    fetchHistory({ symbol: follow, interval, count, endTime: end }),
  ]);

  const report = analyzeLeadLag(leadCandles, followCandles, params);
  console.log("\n" + formatLeadLag(report, { lead, follow, barMin, breakeven }));

  // Sensitivity: the same test across lead-move sizes. An edge that only shows
  // at one hand-picked threshold is a fitted number, not an edge.
  const sweep = (flags.get("sweep") ?? "0.5,0.75,1,1.5,2,3").split(",").map(Number).filter((x) => x > 0);
  const sweepRows = sweep.map((movePct) => {
    const r = analyzeLeadLag(leadCandles, followCandles, { ...params, minLeadPct: movePct / 100 });
    return { movePct, all: r.all, aligned: r.byPivot.aligned, alignedLed: r.alignedLed };
  });
  const cell = (b: { n: number; winRate: number }): string =>
    b.n === 0 ? "—".padStart(14) : `${(b.winRate * 100).toFixed(1)}% (n=${b.n})`.padStart(14);
  console.log(
    `\nBy lead-move size (win rate, breakeven ${(breakeven * 100).toFixed(1)}%)\n` +
      `  ${"move ≥".padEnd(8)}${"all".padStart(14)}${"+pivot".padStart(14)}${"+pivot, led".padStart(14)}\n` +
      sweepRows
        .map((s) => `  ${`${s.movePct}%`.padEnd(8)}${cell(s.all)}${cell(s.aligned)}${cell(s.alignedLed)}`)
        .join("\n") +
      "\n"
  );

  if (flags.get("json") === "true") {
    console.log("----- COPY BELOW (JSON) -----");
    console.log(JSON.stringify({ lead, follow, barMin, days, skipDays, breakeven, generated: new Date(end).toISOString(), report, sweep: sweepRows }));
    console.log("----- COPY ABOVE -----\n");
  }
}

async function cmdAave(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const dispatcher = buildDispatcher(cfg);
  if (flags.get("test") === "true") {
    await dispatcher.dispatch({
      symbol: "AAVE-TEST", timeframeMin: 0, direction: "NONE", confidence: 0, entryPrice: 0,
      reason: "TEST — this is what an Aave health alert looks like. Your position was not read.",
      strategy: "aave-health", live: false, ts: Date.now(), kind: "info",
    });
    return;
  }
  const aave = aaveConfigFrom(flags);
  if (aave === null) {
    // Scheduled run with nothing armed yet: skip cleanly rather than fail the job.
    console.log("[aave] not configured — set AAVE_ADDRESS (your PUBLIC wallet address) to arm. Skipping.");
    return;
  }
  const monitor = new AaveHealthMonitor(aave, dispatcher);
  if (flags.get("status") === "true") return monitor.status();
  if (flags.get("once") === "true") {
    await monitor.checkOnce();
    return;
  }
  const shutdown = () => monitor.stop();
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  const forMin = flags.get("for");
  await monitor.start(Number(flags.get("interval") ?? 5), forMin === undefined ? undefined : Number(forMin));
}

/**
 * 24h band test: does the closer, retested edge of the last 24h range pick the
 * trade? A = as a filter on fade calls, B = as a strategy on its own.
 */
/**
 * Up-down middle on fade calls: when a call is in the money some minutes in,
 * add the opposite bet to the same expiry (both win if price settles between).
 * Also scores the double-down mirror. Sweeps the check time and minimum move.
 *   updown [--days 540] [--checks 5,10,15] [--moves 0,0.05,0.1,0.2] [--skip-days N]
 */
async function cmdUpDown(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const lead = (flags.get("lead") ?? cfg.signalSymbol ?? "COREUSDT").toUpperCase();
  const targets = (flags.get("target") ?? "BTCUSDT,ETHUSDT").toUpperCase().split(",").filter((x) => x.length > 0);
  const days = Number(flags.get("days") ?? 540);
  const count = Math.ceil((days * 1440) / 5);
  const breakeven = 1 / cfg.payout;
  const winProfit = cfg.payout - 1;
  const checks = (flags.get("checks") ?? "5,10,15").split(",").map((m) => Math.round(Number(m) / 5)).filter((b) => b >= 1 && b < DEFAULT_FADE_PARAMS.holdBars);
  const moves = (flags.get("moves") ?? "0,0.05,0.1,0.2").split(",").map((x) => Number(x) / 100).filter((x) => x >= 0);
  const end = Date.now() - Number(flags.get("skip-days") ?? 0) * 86_400_000;
  console.error(`[updown] fetching ${count} × 5m bars each for ${[lead, ...targets].join(", ")}…`);
  const series: Candle[][] = [];
  for (const symbol of [lead, ...targets]) series.push(await fetchHistory({ symbol, interval: "5m", count, endTime: end }));
  const [leadCandles, ...targetCandles] = series;
  const first = leadCandles![0]?.closeTime ?? 0;
  console.log(`period ${new Date(first).toISOString().slice(0, 10)} → ${new Date(end).toISOString().slice(0, 10)} · lead ${lead} · payout ${cfg.payout}×`);
  for (let k = 0; k < targets.length; k++) {
    const rows = [];
    for (const checkBars of checks) {
      for (const minMovePct of moves) {
        const p = { ...DEFAULT_UPDOWN_PARAMS, checkBars, minMovePct, winProfit };
        const trades = upDownTrades(leadCandles!, targetCandles[k]!, p);
        rows.push({ checkBars, minMovePct, stats: upDownStats(trades, p), thirds: thirdsOf(trades).map((t) => upDownStats(t, p)) });
      }
    }
    console.log("\n" + formatUpDown(targets[k]!, rows, breakeven));
  }
}

/**
 * 4h value-area breakout settled at the next session boundary (Asia 00:00 UTC,
 * London open, NY open, NY close). Scores follow and fade, with 30m/60m controls.
 *   vabreak [--days 540] [--skip-days N] [--target BTCUSDT,ETHUSDT] [--bins 24]
 */
async function cmdVaBreak(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const targets = (flags.get("target") ?? "BTCUSDT,ETHUSDT").toUpperCase().split(",").filter((x) => x.length > 0);
  const days = Number(flags.get("days") ?? 540);
  const count = Math.ceil((days * 1440) / 5);
  const breakeven = 1 / cfg.payout;
  const end = Date.now() - Number(flags.get("skip-days") ?? 0) * 86_400_000;
  const params = { ...DEFAULT_VA_PARAMS, bins: Number(flags.get("bins") ?? DEFAULT_VA_PARAMS.bins) };
  for (const symbol of targets) {
    console.error(`[vabreak] fetching ${count} × 5m bars for ${symbol}…`);
    const candles = await fetchHistory({ symbol, interval: "5m", count, endTime: end });
    const first = candles[0]?.openTime ?? 0;
    console.log(`\nperiod ${new Date(first).toISOString().slice(0, 10)} → ${new Date(end).toISOString().slice(0, 10)} · payout ${cfg.payout}×`);
    console.log(formatVa(symbol, vaTrades(candles, params), breakeven));
  }
}

/**
 * Perp hedge on fade calls: every fade call (default fade params) also opens a
 * perp of h × stake notional at leverage L the OTHER way, closed at expiry.
 * 1m bars over each hold (cached in data/) decide liquidations. Research only.
 *   hedge [--days 540] [--skip-days N] [--target BTCUSDT,ETHUSDT] [--h 0,0.25,0.5,1,2,5]
 *         [--lev 5,10,25,50,100,400] [--fee 0.05] [--mm 0.5]
 */
async function cmdHedge(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const lead = (flags.get("lead") ?? cfg.signalSymbol ?? "COREUSDT").toUpperCase();
  const targets = (flags.get("target") ?? "BTCUSDT,ETHUSDT").toUpperCase().split(",").filter((x) => x.length > 0);
  const days = Number(flags.get("days") ?? 540);
  const skipDays = Number(flags.get("skip-days") ?? 0);
  const count = Math.ceil((days * 1440) / 5);
  const end = Date.now() - skipDays * 86_400_000;
  const list = (k: string, d: number[]): number[] => (flags.get(k) === undefined ? d : flags.get(k)!.split(",").map(Number).filter((x) => Number.isFinite(x) && x >= 0));
  const sizes = list("h", HEDGE_SIZES);
  const levs = list("lev", LEVERAGES).filter((x) => x > 0);
  const params = {
    ...DEFAULT_HEDGE_PARAMS,
    payout: cfg.payout,
    feeRate: Number(flags.get("fee") ?? DEFAULT_HEDGE_PARAMS.feeRate * 100) / 100,
    maintenance: Number(flags.get("mm") ?? DEFAULT_HEDGE_PARAMS.maintenance * 100) / 100,
  };
  // 1m paths come from the primary feed only, so one venue prices every path.
  const pathSource = (process.env.FEED_SOURCE ?? "okx").trim().toLowerCase();
  const fade = DEFAULT_FADE_PARAMS;
  const holdMs = fade.holdBars * 5 * 60_000;

  console.error(`[hedge] fetching ${count} × 5m bars each for ${[lead, ...targets].join(", ")}…`);
  const series: Candle[][] = [];
  for (const symbol of [lead, ...targets]) series.push(await fetchHistory({ symbol, interval: "5m", count, endTime: end }));
  const [leadCandles, ...targetCandles] = series;

  for (let k = 0; k < targets.length; k++) {
    const symbol = targets[k]!;
    const { lead: l, btc: tgt } = alignSeries(leadCandles!, targetCandles[k]!);
    const events = findFadeEvents(l, tgt, fade);
    const closeAt = new Map<number, number>();
    for (const c of tgt) closeAt.set(c.closeTime, c.close);

    // 1m path cache: entry time → 1m bars of the hold.
    const cachePath = `data/hedge-paths-${symbol}-${pathSource}.json`;
    let cache: Record<string, Candle[]> = {};
    try {
      cache = JSON.parse(readFileSync(cachePath, "utf8")) as Record<string, Candle[]>;
    } catch {
      cache = {};
    }
    const todo = events.filter((e) => cache[String(e.time)] === undefined);
    console.error(`[hedge] ${symbol}: ${events.length} fade calls, ${todo.length} 1m paths to fetch from ${pathSource}`);
    const failed: string[] = [];
    let done = 0;
    const worker = async (): Promise<void> => {
      for (let e = todo.shift(); e !== undefined; e = todo.shift()) {
        const t0 = e.time + 1;
        let bars: Candle[] | null = null;
        for (let attempt = 0; attempt < 3 && bars === null; attempt++) {
          try {
            bars = (await fetchHistory({ symbol, interval: "1m", count: 30, endTime: t0 + holdMs - 60_000, sources: [pathSource] })).filter(
              (c) => c.openTime >= t0 && c.openTime < t0 + holdMs
            );
          } catch (err) {
            if (attempt === 2) failed.push(`${new Date(e.time).toISOString()}: ${(err as Error).message}`);
            await new Promise((r) => setTimeout(r, 1500));
          }
        }
        if (bars !== null) cache[String(e.time)] = bars;
        if (++done % 200 === 0) {
          console.error(`[hedge] ${symbol}: ${done} paths fetched`);
          mkdirSync(dirname(cachePath), { recursive: true });
          writeFileSync(cachePath, JSON.stringify(cache));
        }
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, JSON.stringify(cache));
    if (failed.length > 0) {
      throw new Error(`[hedge] ${symbol}: ${failed.length} 1m path(s) could not be fetched from ${pathSource} — stopping rather than guessing. First: ${failed[0]}`);
    }

    let missingPaths = 0;
    const trades: HedgeTrade[] = events.map((e) => {
      const entry = closeAt.get(e.time)!;
      const path = cache[String(e.time)] ?? [];
      if (path.length < fade.holdBars * 5) missingPaths++;
      return { time: e.time, bet: e.bet, won: e.won, entry, exit: entry * (1 + e.holdPct), path };
    });
    const from = tgt[0]?.openTime ?? 0;
    const to = tgt[tgt.length - 1]?.closeTime ?? end;
    console.log("\n" + formatHedge(`${lead} fade → ${symbol}`, trades, { from, to }, { params, sizes, levs, missingPaths }));
  }
}

/**
 * The middle: a first 30m binary bet, then an OPPOSITE bet for the same expiry
 * once price has moved g in the first bet's favour within k minutes. Entries:
 * every fade call (default fade params, bet UP) and, as a control, every 30m on
 * the clock (UP-first and DOWN-first). Scored on 1m bars from one venue
 * (FEED_SOURCE, default okx), cached in data/. Research only.
 *   middle [--days 540] [--skip-days N] [--target BTCUSDT,ETHUSDT] [--entries fade,clock]
 */
async function cmdMiddle(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const lead = (flags.get("lead") ?? cfg.signalSymbol ?? "COREUSDT").toUpperCase();
  const targets = (flags.get("target") ?? "BTCUSDT,ETHUSDT").toUpperCase().split(",").filter((x) => x.length > 0);
  const entries = (flags.get("entries") ?? "fade,clock").toLowerCase().split(",");
  const days = Number(flags.get("days") ?? 540);
  const skipDays = Number(flags.get("skip-days") ?? 0);
  const count = Math.ceil((days * 1440) / 5);
  const end = Math.floor((Date.now() - skipDays * 86_400_000) / 300_000) * 300_000;
  const start = end - days * 86_400_000;
  const source = (process.env.FEED_SOURCE ?? "okx").trim().toLowerCase();

  let leadCandles: Candle[] = [];
  const fade5m: Candle[][] = [];
  if (entries.includes("fade")) {
    console.error(`[middle] fetching ${count} × 5m bars each for ${[lead, ...targets].join(", ")}…`);
    leadCandles = await fetchHistory({ symbol: lead, interval: "5m", count, endTime: end });
    for (const symbol of targets) fade5m.push(await fetchHistory({ symbol, interval: "5m", count, endTime: end }));
  }

  for (let k = 0; k < targets.length; k++) {
    const symbol = targets[k]!;
    const c1 = await fetchSpan(symbol, "1m", start - 60_000, end + 31 * 60_000, `data/candles-${symbol}-1m.json`, [source]);
    const closeAt = new Map<number, number>();
    for (const c of c1) closeAt.set(c.openTime + 60_000, c.close);
    const expected = Math.round((end - start) / 60_000);
    const have = c1.filter((c) => c.openTime >= start && c.openTime < end).length;
    console.log(`\n${symbol} 1m bars from ${source}: ${have} of ${expected} minutes in the window (${((have / expected) * 100).toFixed(2)}%)`);
    if (have < expected * 0.95) throw new Error(`[middle] ${symbol}: only ${have}/${expected} 1m bars from ${source} — stopping rather than guessing`);
    const refPrice = c1[c1.length - 1]?.close ?? 0;
    const sets: { label: string; calls: Call[] }[] = [];
    if (entries.includes("fade")) {
      const { lead: l, btc: tgt } = alignSeries(leadCandles, fade5m[k]!);
      const events = findFadeEvents(l, tgt, DEFAULT_FADE_PARAMS).filter((e) => e.time + 1 >= start && e.time + 1 < end);
      sets.push({ label: `${lead} dump-fade calls (UP first) → ${symbol}`, calls: events.map((e) => ({ time: e.time + 1, bet: e.bet })) });
    }
    if (entries.includes("clock")) {
      sets.push({ label: `every 30m on the clock, UP first · ${symbol}`, calls: clockCalls(start, end - 30 * 60_000, "UP") });
      sets.push({ label: `every 30m on the clock, DOWN first · ${symbol}`, calls: clockCalls(start, end - 30 * 60_000, "DOWN") });
    }
    for (const set of sets) {
      const { pairs, skipped } = buildPairs(closeAt, set.calls);
      console.log("\n" + formatMiddle(pairs, { label: set.label, from: start, to: end, skipped, refPrice }));
    }
  }
}

/**
 * Rebuild the fade alert journal from saved fade-watch job logs (the live one
 * was wiped by cache misses). Writes JSONL in FadeJournal's format and scores it
 * the way `fadewatch --report` does. Writes a file only; sends nothing.
 *   fadejournal --logs DIR [--out reports/fade-journal-rebuilt.jsonl]
 *   fadejournal --merge reports/fade-journal-rebuilt.jsonl [--into data/fade-journal.jsonl]
 * --merge adds the rebuilt calls the live journal lacks (matched on symbol@barClose),
 * keeps every live row untouched, backs the old file up first, and is idempotent.
 */
async function cmdFadeJournal(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const mergeFrom = flags.get("merge");
  if (mergeFrom !== undefined) {
    const into = flags.get("into") ?? "./data/fade-journal.jsonl";
    const live = (() => {
      try {
        return readFileSync(into, "utf8");
      } catch {
        return "";
      }
    })();
    const m = mergeJournal(live, readFileSync(mergeFrom, "utf8"));
    if (m.added === 0) {
      console.log(`[fadejournal] ${into}: nothing to add (${m.kept} rows; all ${m.alreadyThere} rebuilt calls already there)`);
      return;
    }
    mkdirSync(dirname(into), { recursive: true });
    if (live !== "") {
      const backup = `${into}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      writeFileSync(backup, live);
      console.log(`[fadejournal] backed up the live journal to ${backup}`);
    }
    writeFileSync(into, m.text);
    console.log(`[fadejournal] ${into}: kept ${m.kept} live rows untouched, added ${m.added} recovered calls (${m.alreadyThere} already there) → ${m.kept + m.added} rows`);
    return;
  }
  const logsDir = flags.get("logs");
  if (logsDir === undefined) throw new Error("--logs DIR is required (a folder of fade-watch job logs, *.txt)");
  const out = flags.get("out") ?? "reports/fade-journal-rebuilt.jsonl";
  const lead = (flags.get("lead") ?? cfg.signalSymbol ?? "COREUSDT").toUpperCase();
  const feed = process.env.FEED_SOURCE ?? "binance";
  const files = (await readdir(logsDir)).filter((f) => f.endsWith(".txt")).sort();
  let alerts: LoggedAlert[] = [];
  let journalCount: { at: string; n: number } | null = null;
  for (const f of files) {
    const text = await readFile(`${logsDir}/${f}`, "utf8");
    alerts.push(...parseLoggedAlerts(text));
    for (const m of text.matchAll(/^(\S+Z) (\d+) alerts · \d+ settled/gm)) {
      if (journalCount === null || m[1]! > journalCount.at) journalCount = { at: m[1]!, n: Number(m[2]) };
    }
  }
  alerts = dedupeLogged(alerts).filter((a) => a.holdMin === 30);
  if (alerts.length === 0) throw new Error(`no fade alerts in ${files.length} log file(s) under ${logsDir}`);
  const first = alerts[0]!.sentAt;
  const last = alerts[alerts.length - 1]!.sentAt;
  const from = first - 2 * 86_400_000; // a full 24h band behind the first call
  const end = Math.min(Date.now(), last + 3_600_000);
  const count = Math.ceil((end - from) / 300_000) + 1;
  const symbols = [...new Set(alerts.map((a) => a.symbol))];
  const series: Record<string, Candle[]> = {};
  for (const s of [lead, ...symbols]) {
    console.error(`[fadejournal] fetching ${count} × 5m bars for ${s} from ${feed}…`);
    series[s] = await fetchHistory({ symbol: s, interval: "5m", count, endTime: end });
  }
  const { calls, issues } = rebuildCalls(alerts, series[lead]!, series, { leadSymbol: lead, params: DEFAULT_FADE_PARAMS, band: NEAR_LOW_FILTER.band });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, toJsonl(calls));

  // Score exactly as `fadewatch --report` does: last 1m close before the settle.
  const priceAtSettle = async (symbol: string, ts: number): Promise<number | null> => {
    const page = await fetchKlines({ symbol, interval: "1m", limit: 3, endTime: ts });
    const done = page.filter((c) => c.closeTime < ts);
    return done[done.length - 1]?.close ?? null;
  };
  const settles = new Map<string, number | null>();
  const cachedPrice = async (symbol: string, ts: number): Promise<number | null> => {
    const k = `${symbol}@${ts}`;
    if (!settles.has(k)) settles.set(k, await priceAtSettle(symbol, ts));
    return settles.get(k)!;
  };
  const score = await scoreFadeCalls(calls, Date.now(), cachedPrice);
  // Calls the dollar rounding of the displayed price could flip.
  const unsure = calls.filter((c) => {
    const s = settles.get(`${c.symbol}@${c.settleAt}`);
    return s !== undefined && s !== null && Math.abs(s - c.alertPrice) <= roundingMargin(c);
  });
  const p = (x: number): string => `${(x * 100).toFixed(1)}%`;
  const day = (t: number): string => new Date(t).toISOString().slice(0, 10);
  const byMonth = new Map<string, number>();
  for (const c of calls) byMonth.set(day(c.ts).slice(0, 7), (byMonth.get(day(c.ts).slice(0, 7)) ?? 0) + 1);
  console.log(`═══════ Fade journal rebuilt from job logs ═══════`);
  console.log(`${files.length} job logs · ${alerts.length} distinct 30m alerts · ${day(first)} → ${day(last)} · prices ${feed} 5m (settle: 1m)`);
  if (journalCount !== null) console.log(`the bot's own journal at its last report (${journalCount.at.slice(0, 16)}Z): ${journalCount.n} alerts → ${calls.length - journalCount.n} recovered`);
  console.log(`written: ${out} (${calls.length} rows, FadeJournal format; no Telegram message ids — they are not in the logs)`);
  for (const s of symbols) console.log(`  ${s.padEnd(10)} ${calls.filter((c) => c.symbol === s).length}`);
  console.log(`  by month: ${[...byMonth].map(([m, n]) => `${m} ${n}`).join(" · ")}`);
  console.log(`  with MSTR reading: ${calls.filter((c) => c.confirm !== undefined).length} · with 24h band: ${calls.filter((c) => c.band !== undefined).length}`);
  console.log(`\nScored like fadewatch --report (from the alert price, flat = loss, breakeven ${p(1 / cfg.payout)}):`);
  console.log(`  ${score.settled} settled · ${score.pending} pending · win ${p(score.winRate)} (95% floor ${p(score.wilsonLow)})`);
  for (const [s, b] of Object.entries(score.bySymbol)) console.log(`  ${s.padEnd(10)} n=${b.n}  win ${p(b.wins / b.n)}`);
  console.log(`  ${unsure.length} call(s) settled within the ±$0.50 rounding of the displayed alert price — their result could flip:`);
  for (const c of unsure) console.log(`    ${c.symbol} ${new Date(c.ts).toISOString().slice(0, 16)}Z  alert ${c.alertPrice}  settle ${settles.get(`${c.symbol}@${c.settleAt}`)}`);
  console.log(`\nChecks against the logs: ${issues.length === 0 ? `all ${calls.length} setups reproduced from the ${feed} feed at the logged 5m close` : `${issues.length} issue(s)`}`);
  for (const i of issues) console.log(`  ${i.symbol} ${new Date(i.sentAt).toISOString().slice(0, 19)}Z  ${i.issue}`);
  console.log("═══════════════════════════════════");
}

/**
 * After-expiry check: does price run the bet's way right after a 30m call
 * settles, beyond what random windows at the same clock time do? Research only.
 * Backtest calls = the live fade rule (default fade params) on BTC/ETH; with
 * --logs DIR it reads the live alerts from saved fade-watch job logs instead.
 *   postexpiry [--days 540] [--skip-days N] [--target BTCUSDT,ETHUSDT] [--logs DIR]
 */
async function cmdPostExpiry(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const breakeven = 1 / cfg.payout;
  const targets = (flags.get("target") ?? "BTCUSDT,ETHUSDT").toUpperCase().split(",").filter((x) => x.length > 0);
  const feed = process.env.FEED_SOURCE ?? "binance";
  const logsDir = flags.get("logs");
  const day = (t: number): string => new Date(t).toISOString().slice(0, 10);

  if (logsDir !== undefined) {
    const files = (await readdir(logsDir)).filter((f) => f.endsWith(".txt"));
    let alerts: LiveAlert[] = [];
    for (const f of files) alerts.push(...parseAlertLog(await readFile(`${logsDir}/${f}`, "utf8")));
    alerts = dedupeAlerts(alerts);
    if (alerts.length === 0) throw new Error(`no fade alerts found in ${files.length} log file(s) under ${logsDir}`);
    const first = alerts[0]!.time;
    const last = alerts[alerts.length - 1]!.time;
    console.log(`live fade alerts from ${files.length} fade-watch job logs: ${alerts.length} calls · ${day(first)} → ${day(last)} · prices FEED_SOURCE=${feed} 5m`);
    // Baseline needs history either side; take 30 days before the first call.
    const from = first - 30 * 86_400_000;
    const end = Math.min(Date.now(), last + 2 * 3_600_000);
    const count = Math.ceil((end - from) / 300_000) + 1;
    for (const symbol of [...new Set(alerts.map((a) => a.symbol))].filter((s) => targets.includes(s))) {
      const mine = alerts.filter((a) => a.symbol === symbol);
      console.error(`[postexpiry] fetching ${count} × 5m bars for ${symbol}…`);
      const candles = await fetchHistory({ symbol, interval: "5m", count, endTime: end });
      const r = analyzePostExpiry(mine, candles, cfg.payout);
      console.log("\n" + formatPostExpiry(`LIVE fade alerts → ${symbol}`, r, { breakeven, period: `calls ${day(first)} → ${day(last)} · baseline windows ${day(candles[0]?.openTime ?? from)} → ${day(end)}` }));
    }
    return;
  }

  const lead = (flags.get("lead") ?? cfg.signalSymbol ?? "COREUSDT").toUpperCase();
  const days = Number(flags.get("days") ?? 540);
  const skipDays = Number(flags.get("skip-days") ?? 0);
  const count = Math.ceil((days * 1440) / 5);
  const end = Date.now() - skipDays * 86_400_000;
  console.error(`[postexpiry] fetching ${count} × 5m bars each for ${[lead, ...targets].join(", ")}…`);
  const series: Candle[][] = [];
  for (const symbol of [lead, ...targets]) series.push(await fetchHistory({ symbol, interval: "5m", count, endTime: end }));
  const [leadCandles, ...targetCandles] = series;
  for (let k = 0; k < targets.length; k++) {
    const { lead: l, btc: tgt } = alignSeries(leadCandles!, targetCandles[k]!);
    const events = findFadeEvents(l, tgt, DEFAULT_FADE_PARAMS);
    const r = analyzePostExpiry(events.map((e) => ({ time: e.time, bet: e.bet })), tgt, cfg.payout);
    const period = `period ${day(tgt[0]?.openTime ?? 0)} → ${day(tgt[tgt.length - 1]?.closeTime ?? end)} (UTC) · ${tgt.length} aligned 5m bars · prices FEED_SOURCE=${feed}`;
    console.log("\n" + formatPostExpiry(`${lead} fade backtest → ${targets[k]}`, r, { breakeven, period }));
  }
}

/**
 * Candles covering [from, to], fetched as 30-day chunks a few at a time (long
 * 1m histories are thousands of pages), merged and cached in `cachePath`.
 * A cache that already covers the span is reused as is.
 */
async function fetchSpan(symbol: string, interval: Interval, from: number, to: number, cachePath: string, sources?: readonly string[]): Promise<Candle[]> {
  const step = intervalMs(interval);
  const byTime = new Map<number, Candle>();
  try {
    for (const c of parseFixture(readFileSync(cachePath, "utf8"))) byTime.set(c.openTime, c);
  } catch {
    // no cache yet
  }
  const chunk = 30 * 86_400_000;
  const jobs: { end: number; count: number }[] = [];
  for (let a = from; a < to; a += chunk) {
    const z = Math.min(to, a + chunk);
    // Skip a chunk the cache already covers (allowing exchange gaps of < 1%).
    let have = 0;
    for (let t = Math.ceil(a / step) * step; t < z; t += step) if (byTime.has(t)) have++;
    if (have >= ((z - a) / step) * 0.99) continue;
    jobs.push({ end: z, count: Math.ceil((z - a) / step) + 1 });
  }
  let done = 0;
  const worker = async (): Promise<void> => {
    for (let j = jobs.shift(); j !== undefined; j = jobs.shift()) {
      for (const c of await fetchHistory({ symbol, interval, count: j.count, endTime: j.end, ...(sources ? { sources } : {}) })) byTime.set(c.openTime, c);
      console.error(`[speedbursts] ${symbol} ${interval}: chunk ${++done} done`);
    }
  };
  if (jobs.length > 0) {
    await Promise.all(Array.from({ length: Math.min(6, jobs.length) }, worker));
    const all = [...byTime.values()].sort((a, b) => a.openTime - b.openTime);
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, candlesToFixture(all));
  }
  return [...byTime.values()].filter((c) => c.openTime >= from && c.openTime <= to).sort((a, b) => a.openTime - b.openTime);
}

/**
 * Losing bursts on Speed Markets (Arbitrum) → bet the retrace. Reads every
 * SpeedMarketsAMM bet from on-chain logs (cached in data/, wallet addresses
 * never printed), scores outcomes from the price feed, and runs the fixed grid.
 *   speedbursts [--refresh] [--asset BTC] [--skip-days N] [--days N] [--chained] [--outcome onchain]
 */
async function cmdSpeedBursts(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const breakeven = 1 / cfg.payout;
  const asset = (flags.get("asset") ?? "BTC").toUpperCase();
  const cachePath = flags.get("cache") ?? "data/speedmarkets-arbitrum.json";
  let cache: SpeedCache | null = null;
  try {
    cache = JSON.parse(readFileSync(cachePath, "utf8")) as SpeedCache;
  } catch {
    cache = null;
  }
  if (cache === null || flags.get("refresh") === "true") {
    mkdirSync(dirname(cachePath), { recursive: true });
    cache = await syncSpeedBets(
      cache,
      (m) => console.error(`[speedbursts] ${m}`),
      (c) => writeFileSync(cachePath, JSON.stringify(c))
    );
  }
  const missing = cache.bets.filter((b) => b.asset === asset && b.collateral === undefined);
  if (missing.length > 0) {
    await fillCollateral(missing);
    writeFileSync(cachePath, JSON.stringify(cache));
  }
  const end = Date.now() - Number(flags.get("skip-days") ?? 0) * 86_400_000;
  const days = flags.get("days") !== undefined ? Number(flags.get("days")) : null;
  const inRange = cache.bets.filter((b) => b.asset === asset && b.strikeTime <= end && (days === null || b.createdAt >= end - days * 86_400_000));
  // Only USDC / USDT bets count; other collateral (OVER, WBTC, …) is left out.
  const all = inRange.filter(isStableBet);
  if (all.length === 0) throw new Error(`no ${asset} bets in range`);
  const keys = new Map<string, number>();
  const bets: BurstBet[] = all.map((b) => ({
    createdAt: b.createdAt,
    strikeTime: b.strikeTime,
    strikePrice: b.strikePrice,
    direction: b.direction,
    wallet: keys.get(b.wallet) ?? keys.set(b.wallet, keys.size).get(b.wallet)!,
  }));
  const start = Math.floor(bets[0]!.createdAt / 86_400_000) * 86_400_000;
  const last = Math.max(...bets.map((b) => b.strikeTime));
  // Halves and thirds span the bet history itself (whole days), not the time since.
  const sliceEnd = Math.min(end, Math.ceil(last / 86_400_000) * 86_400_000 + 3_600_000);
  const symbol = `${asset}USDT`;
  const pad = (Math.max(...HOLDS) + 180) * 60_000;
  const tail = Math.min(Date.now(), last + pad);
  console.error(`[speedbursts] ${bets.length} ${asset} bets; fetching 1m and 5m ${symbol} bars ${new Date(start).toISOString().slice(0, 10)} → ${new Date(tail).toISOString().slice(0, 10)}…`);
  const [c1, c5] = [
    await fetchSpan(symbol, "1m", start - 60_000, tail, `data/candles-${symbol}-1m.json`),
    await fetchSpan(symbol, "5m", start - 300 * 60_000, tail, `data/candles-${symbol}-5m.json`),
  ];
  const onchain = flags.get("outcome") === "onchain";
  const feedScored = scoreBets(bets, c1);
  // Sensitivity only: the contract's own settled win/lose flag. Never a price.
  const scored = onchain ? bets.map((b, i) => ({ ...b, lost: all[i]!.onchainUserWon === undefined ? null : !all[i]!.onchainUserWon })) : feedScored;
  const short = scored.filter(isShort);
  const known = scored.filter((b) => b.lost !== null);
  const both = all.map((b, i) => ({ chain: b.onchainUserWon, lost: feedScored[i]!.lost, short: isShort(bets[i]!) })).filter((x) => x.chain !== undefined && x.lost !== null);
  const agreement = (xs: typeof both): string => (xs.length === 0 ? "—" : `${((xs.filter((x) => x.chain === !x.lost).length / xs.length) * 100).toFixed(1)}% of ${xs.length}`);
  const buyins = all.map((b) => b.buyin / 1e6).sort((x, y) => x - y);
  const q = (f: number): string => (buyins.length === 0 ? "—" : `$${buyins[Math.floor((buyins.length - 1) * f)]!.toFixed(2)}`);
  const iso = (t: number): string => new Date(t).toISOString().slice(0, 16).replace("T", " ");
  const feed = process.env.FEED_SOURCE ?? "binance";
  const lines = [
    `source: Arbitrum event logs via ${ARBITRUM_RPC}, SpeedMarketsAMM ${SPEED_MARKETS_AMM}, to block ${cache.toBlock}`,
    `        address from Thales' published deployments (npm @thales-dao/contracts, scripts/deployments.json, arbitrumOne)`,
    `bets: ${bets.length} ${asset} single bets · ${iso(bets[0]!.createdAt)} → ${iso(bets[bets.length - 1]!.createdAt)} UTC · ${keys.size} distinct wallets`,
    `      UP ${bets.filter((b) => b.direction === "UP").length} · DOWN ${bets.filter((b) => b.direction === "DOWN").length} · expiry ≤ 15m: ${short.length} (${short.filter((b) => b.lost === true).length} lost) · outcome known: ${known.length}`,
    `      USDC/USDT bets only (${all.filter((b) => b.collateral !== null && STABLES[b.collateral!] === "USDT").length} of them USDT); ${inRange.length - all.length} bets in other collateral left out · buy-in median ${q(0.5)}, 95th pct ${q(0.95)}, max ${q(1)}`,
    `outcomes in this run: ${onchain ? "the contract's settled win/lose flag (SENSITIVITY run)" : `${feed} 1m price at the minute nearest expiry vs the bet's strike (PRIMARY run)`}`,
    `      feed outcome matches the on-chain result on ${agreement(both)} (short bets: ${agreement(both.filter((x) => x.short))})`,
    `prices: ${symbol} from FEED_SOURCE=${feed}, ${c1.length} × 1m, ${c5.length} × 5m bars`,
    `grid (fixed in advance): counting all wallets / single wallet × W 60/120m × N 5/10/20; quiet 15m; holds ${HOLDS.join("/")}m`,
    `control: up to ${CONTROL_K} nearest bars with a same-sign W-move 0.8–1.25× the signal's and no burst; controls overlap, so their floor is optimistic`,
    `halves/thirds: equal calendar slices of ${iso(start)} → ${iso(sliceEnd)}`,
  ];
  if (flags.get("chained") === "true") {
    const n = await countChained(DEFAULT_FROM_BLOCK, cache.toBlock);
    lines.push(`chained (multi-leg) bets on ChainedSpeedMarketsAMM ${CHAINED_SPEED_MARKETS_AMM}: ${n} (all assets), left out: legs mix directions`);
  }
  const cells = runBurstGrid(scored, bars5(c5), start, sliceEnd, breakeven);
  console.log(formatBursts(cells, { title: `Speed Markets losing bursts → bet the retrace · ${asset} · Arbitrum`, be: breakeven, lines }));
}

/**
 * Losing bursts on PancakeSwap Prediction (BTCUSD, BNB Chain) → bet the retrace.
 * Round totals only (each round's UP / DOWN pool, settled by the contract's own
 * Chainlink prices); no wallets, so only the all-wallets mode runs. Same grid,
 * scoring, control and slices as speedbursts.
 *   pancakebursts [--refresh] [--skip-days N] [--days N]
 */
async function cmdPancakeBursts(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const breakeven = 1 / cfg.payout;
  const cachePath = flags.get("cache") ?? "data/pancake-prediction-btc.json";
  let cache: RoundsCache | null = null;
  try {
    cache = JSON.parse(readFileSync(cachePath, "utf8")) as RoundsCache;
  } catch {
    cache = null;
  }
  if (cache === null || flags.get("refresh") === "true") {
    mkdirSync(dirname(cachePath), { recursive: true });
    cache = await syncRounds(
      cache,
      (m) => console.error(`[pancakebursts] ${m}`),
      (c) => writeFileSync(cachePath, JSON.stringify(c))
    );
    writeFileSync(cachePath, JSON.stringify(cache));
  }
  const end = Date.now() - Number(flags.get("skip-days") ?? 0) * 86_400_000;
  const days = flags.get("days") !== undefined ? Number(flags.get("days")) : null;
  const rounds = cache.rounds.filter((r) => r.closeAt <= end && (days === null || r.startAt >= end - days * 86_400_000));
  if (rounds.length === 0) throw new Error("no rounds in range");
  const scored = roundsToBets(rounds);
  const sum = summarizeRounds(rounds);
  const start = Math.floor(rounds[0]!.startAt / 86_400_000) * 86_400_000;
  const last = rounds[rounds.length - 1]!.closeAt;
  const sliceEnd = Math.min(end, Math.ceil(last / 86_400_000) * 86_400_000 + 3_600_000);
  const symbol = "BTCUSDT";
  const tail = Math.min(Date.now(), last + (Math.max(...HOLDS) + 180) * 60_000);
  console.error(`[pancakebursts] ${rounds.length} rounds; fetching 5m ${symbol} bars…`);
  const c5 = await fetchSpan(symbol, "5m", start - 300 * 60_000, tail, `data/candles-${symbol}-5m.json`);
  const iso = (t: number): string => new Date(t).toISOString().slice(0, 16).replace("T", " ");
  const feed = process.env.FEED_SOURCE ?? "binance";
  const lines = [
    `source: BNB Chain contract state via ${BSC_RPC}, PancakeSwap Prediction BTCUSD ${PANCAKE_PREDICTION_BTC}, rounds(epoch) for epochs ${rounds[0]!.epoch}–${rounds[rounds.length - 1]!.epoch}`,
    `        address from PancakeSwap's docs (docs.pancake.xyz, Prediction FAQ, "What's the Pancake Prediction contract address?", BNB Chain BTCUSD)`,
    `rounds: ${sum.rounds} five-minute rounds · ${iso(rounds[0]!.startAt)} → ${iso(last)} UTC · ${sum.funded} with any money (${((sum.funded / sum.rounds) * 100).toFixed(1)}%)`,
    `        settled by the contract's Chainlink lock/close prices: ${sum.house} ties (house takes the pot), ${sum.void} cancelled (left out)`,
    `        paid-out pool matches the price outcome in ${sum.payoutAgrees} of ${sum.payoutChecked} funded rounds with a payout`,
    `        pot per funded round (BNB): median ${sum.potMedian.toFixed(4)}, 95th pct ${sum.pot95.toFixed(4)}, max ${sum.potMax.toFixed(4)}`,
    `entries: one per round side with money (all bettors of that side together, placed at lock, settling at close) · UP ${sum.upPools} · DOWN ${sum.downPools} · lost ${sum.lostPools}`,
    `        individual bets, bet counts and wallets are not in contract state (they exist only as event logs, which keyless RPCs won't serve for old blocks):`,
    `        "N losers within W" = N rounds within W where that side's money lost; the single-wallet mode cannot run`,
    `prices for the bet: ${symbol} from FEED_SOURCE=${feed}, ${c5.length} × 5m bars`,
    `grid (fixed in advance): all bettors × W ${GRID_WINDOWS_MIN.join("/")}m × N ${GRID_MIN_LOSERS.join("/")}; quiet 15m; holds ${HOLDS.join("/")}m`,
    `        a signal comes 15m after the side's last entry, so W 60m spans at most 11 settled rounds of that side (N 20 cannot fire) and W 120m at most 23`,
    `control: up to ${CONTROL_K} nearest bars with a same-sign W-move 0.8–1.25× the signal's and no burst; controls overlap, so their floor is optimistic`,
    `halves/thirds: equal calendar slices of ${iso(start)} → ${iso(sliceEnd)}`,
  ];
  const cells = runBurstGrid(scored, bars5(c5), start, sliceEnd, breakeven, ["all"]);
  console.log(formatBursts(cells, { title: "PancakeSwap Prediction losing bursts → bet the retrace · BTC · BNB Chain", be: breakeven, lines }));
}

/**
 * Track one wallet spamming a direction on Speed Markets while winning only
 * 1/4 to 1/3 of it. Read-only; never names a wallet.
 *   speedspam                    what is happening now (prints, sends nothing)
 *   speedspam --watch [--every 60] [--minutes N]   poll and alert (console, plus Telegram/Discord if set in .env)
 *   speedspam --test             send one sample alert
 *   (the watcher also paper-trades every alert, with and against the wallet, 30m: a dry-run bot, record weekly)
 *   speedspam --history          how BTC moved after past events (needs the speedbursts cache)
 * Options: [--asset BTC] [--window 120] [--min-bets 2]
 * History only: [--bands "1/4-1/3,<1/4"] win-rate bands ("lo-hi" inclusive, "<hi" under) · [--control N] N random no-event times
 *   [--short-runs] score the live default rule, each short-run scoreboard on its own (exactly 0/3, 1/3, 0/4, 1/4)
 *   and the old 5+ band 1/4–1/3, with alerts per day (ignores --bands)
 */
async function cmdSpeedSpam(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const asset = (flags.get("asset") ?? "BTC").toUpperCase();
  const p: SpamParams = {
    ...DEFAULT_SPAM_PARAMS,
    windowMs: Number(flags.get("window") ?? DEFAULT_SPAM_PARAMS.windowMs / 60_000) * 60_000,
    minBets: Number(flags.get("min-bets") ?? DEFAULT_SPAM_PARAMS.minBets),
  };
  if (flags.get("history") === "true") {
    const cache = JSON.parse(readFileSync(flags.get("cache") ?? "data/speedmarkets-arbitrum.json", "utf8")) as SpeedCache;
    const raw = cache.bets.filter((b) => b.asset === asset && isStableBet(b));
    const keys = new Map<string, number>();
    const bets = raw.map((b) => ({
      createdAt: b.createdAt, strikeTime: b.strikeTime, strikePrice: b.strikePrice, direction: b.direction,
      wallet: keys.get(b.wallet) ?? keys.set(b.wallet, keys.size).get(b.wallet)!,
      lost: b.onchainUserWon === undefined ? null : !b.onchainUserWon,
    }));
    const start = Math.floor(bets[0]!.createdAt / 86_400_000) * 86_400_000;
    const end = Math.max(...bets.map((b) => b.createdAt)) + 3_600_000;
    const c5 = await fetchSpan(`${asset}USDT`, "5m", start, Math.min(Date.now(), end + 3 * 3_600_000), `data/candles-${asset}USDT-5m.json`);
    const c1 = await fetchSpan(`${asset}USDT`, "1m", start, Math.min(Date.now(), end + 3 * 3_600_000), `data/candles-${asset}USDT-1m.json`);
    const be = 1 / cfg.payout;
    const day = (t: number): string => new Date(t).toISOString().slice(0, 10);
    const bands = parseBands(flags.get("bands") ?? "1/4-1/3,<1/4");
    const nControl = Number(flags.get("control") ?? 0);
    console.log(`═══════ One wallet spamming a side, ${flags.get("short-runs") === "true" ? "short runs (live rule, 0/3 1/3 0/4 1/4 alone, old 5+ band)" : bands.map((x) => x.label.replace(" (for comparison)", "")).join(" vs ")} · ${asset} · Speed Markets, Arbitrum ═══════`);
    console.log(`${bets.length} USDC/USDT bets · ${day(start)} → ${day(end)} · contract's own results · prices FEED_SOURCE=${process.env.FEED_SOURCE ?? "binance"}`);
    console.log(`≥ 80% of the wallet's settled short bets (expiry ≤ 15m) on one side · entry = 5m close at/after the event · flat loses · breakeven ${(be * 100).toFixed(1)}%`);
    console.log("win rate (Wilson 95% floor) n · halves and thirds are equal calendar slices, oldest first\n");
    if (flags.get("short-runs") === "true") {
      const per = (ev: { time: number }[], from: number): string => {
        const d = alertsPerDay(ev, from, end);
        return `${d.days} days: median ${d.median}/day · mean ${d.mean.toFixed(2)} · busiest ${d.busiest} (${d.busiestDay}) · days with any ${d.activeDays}`;
      };
      const last90 = end - 90 * 86_400_000;
      for (const w of [60, 120]) {
        const all: { time: number }[] = [];
        for (const { label, p: rp } of shortRunRules(w * 60_000, DEFAULT_SPAM_PARAMS)) {
          const ev = spamEvents(bets, rp);
          all.push(...ev);
          console.log(formatSpamRows(`${label} · ${w}m`, ev, scoreSpam(ev, c5, start, end), be));
          if (label.startsWith("live")) {
            const by = new Map<string, number>();
            for (const e of ev) {
              const k = e.bets <= 4 ? `${e.wins}/${e.bets}` : "5+ band";
              by.set(k, (by.get(k) ?? 0) + 1);
            }
            console.log(`  triggered by: ${["0/3", "1/3", "0/4", "1/4", "5+ band"].map((k) => `${k} ${by.get(k) ?? 0}`).join(" · ")}`);
          }
          console.log(`  alerts per day, all history ${per(ev, start)}`);
          console.log(`  alerts per day, last 90 days ${per(ev.filter((e) => e.time >= last90), last90)}\n`);
          console.log(formatFollowStats(`${label} · ${w}m · 2h`, followStats(ev, c1, start, end)) + "\n");
        }
        if (nControl > 0) {
          const rows = controlRows(all, c5, start, end, w * 60_000, nControl, w * 100 + 3);
          console.log(formatControlRows(`no-event control · ${nControl} random 5m closes ≥ ${w}m from any event above (${w}m)`, rows, be) + "\n");
        }
      }
      return;
    }
    for (const w of [60, 120]) {
      for (const n of [5, 10]) {
        const all: { time: number }[] = [];
        for (const { label: band, lo, hi } of bands) {
          const ev = spamEvents(bets, { ...p, windowMs: w * 60_000, minBets: n, minWinRate: lo, maxWinRate: hi, noFloorUpTo: 0 });
          all.push(...ev);
          console.log(formatSpamRows(`${band} · ≥${n} bets in ${w}m`, ev, scoreSpam(ev, c5, start, end), be) + "\n");
          if (lo > 0) console.log(formatFollowStats(`${band} · ≥${n} bets in ${w}m · 2h`, followStats(ev, c1, start, end)) + "\n");
        }
        if (nControl > 0) {
          const rows = controlRows(all, c5, start, end, w * 60_000, nControl, w * 100 + n);
          console.log(formatControlRows(`no-event control · ${nControl} random 5m closes ≥ ${w}m from any event above (≥${n} bets in ${w}m)`, rows, be) + "\n");
        }
      }
    }
    return;
  }
  if (flags.get("test") === "true") {
    await buildDispatcher(cfg).dispatch({
      symbol: `${asset}USDT`, timeframeMin: 0, direction: "NONE", confidence: 0, entryPrice: 0,
      reason: `✅ TEST: the Speed Markets tracker is on. You'll get a message when one trader keeps betting one side of ${asset} and is losing: 0 of 2, 0 or 1 of 3–4, or 1/4 to 1/3 of 5 or more; and earlier, when 3+ of their bets are still running and all behind. For 2 hours after that you'll also hear when the move fades and when it is fully back. Nothing is being called now.`,
      strategy: "speed-spam", live: false, ts: Date.now(), kind: "info",
    });
    return;
  }
  const watcher = new SpeedSpamWatcher(asset, buildDispatcher(cfg), "data/speedspam-state.json", p);
  if (flags.get("watch") !== "true") {
    const { bets, events } = await watcher.look();
    const since = Date.now() - p.windowMs;
    const recent = bets.filter((b) => b.strikeTime > since);
    const settled = recent.filter((b) => b.lost !== null);
    const side = (d: string): string => {
      const x = settled.filter((b) => b.direction === d);
      return `${d} ${x.length} settled, ${x.filter((b) => b.lost === false).length} won`;
    };
    console.log(`${asset} short bets, last ${p.windowMs / 60_000}m: ${recent.length} from ${new Set(recent.map((b) => b.wallet)).size} wallets · ${side("UP")} · ${side("DOWN")}`);
    const now = events.filter((e) => e.time > since);
    if (now.length === 0) console.log("nobody is spamming one side (0–1 won of 3–4, or 1/4–1/3 of 5+)");
    for (const e of now) console.log(`${new Date(e.time).toISOString().slice(11, 16)} UTC · one wallet betting ${e.side}: won ${e.wins} of ${e.bets}`);
    console.log(watcher.paperRecord());
    return;
  }
  const every = Math.max(20, Number(flags.get("every") ?? 60)) * 1000;
  const until = flags.get("minutes") !== undefined ? Date.now() + Number(flags.get("minutes")) * 60_000 : Infinity;
  console.log(`[speedspam] watching ${asset} every ${every / 1000}s`);
  let lastOk = Date.now();
  let polls = 0;
  while (Date.now() < until) {
    try {
      const sent = await watcher.scan();
      lastOk = Date.now();
      if (sent.length > 0 || polls++ % 30 === 0) console.log(`[speedspam] ${new Date().toISOString().slice(11, 16)} UTC ok · ${sent.length} alert(s)`);
      if (polls % 180 === 1) console.log(watcher.paperRecord());
    } catch (err) {
      console.error(`[speedspam] poll failed: ${(err as Error).message}`);
      // Blind for 15 minutes: exit with an error so the outage shows, rather than sit silent.
      if (Date.now() - lastOk > 15 * 60_000) throw new Error("no successful poll for 15 minutes");
    }
    await new Promise((r) => setTimeout(r, Math.min(every, Math.max(0, until - Date.now()))));
  }
}

async function cmdBand(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const lead = (flags.get("lead") ?? cfg.signalSymbol ?? "COREUSDT").toUpperCase();
  const targets = (flags.get("target") ?? "BTCUSDT,ETHUSDT").toUpperCase().split(",").filter((x) => x.length > 0);
  const days = Number(flags.get("days") ?? 540);
  const count = Math.ceil((days * 1440) / 5);
  const breakeven = 1 / cfg.payout;
  const params: BandParams = {
    ...DEFAULT_BAND_PARAMS,
    lookbackBars: Math.round((Number(flags.get("hours") ?? 24) * 60) / 5),
    prox: Number(flags.get("prox") ?? DEFAULT_BAND_PARAMS.prox),
    tol: Number(flags.get("tol") ?? DEFAULT_BAND_PARAMS.tol * 100) / 100,
    minGapBars: Math.max(1, Math.round(Number(flags.get("gap") ?? 30) / 5)),
    holdBars: Math.max(1, Math.round(Number(flags.get("hold") ?? 30) / 5)),
  };
  // Section A scores fade calls with the fade params' own hold — give it the same --hold as section B.
  const fadeParams: FadeParams = { ...DEFAULT_FADE_PARAMS, holdBars: params.holdBars };
  const end = Date.now() - Number(flags.get("skip-days") ?? 0) * 86_400_000;
  console.error(`[band] fetching ${count} × 5m bars each for ${[lead, ...targets].join(", ")}…`);
  const series: Candle[][] = [];
  for (const symbol of [lead, ...targets]) series.push(await fetchHistory({ symbol, interval: "5m", count, endTime: end }));
  const [leadCandles, ...targetCandles] = series;
  const proxes = (flags.get("prox-sweep") ?? "0.1,0.2,0.3").split(",").map(Number).filter((x) => x > 0);
  const tols = (flags.get("tol-sweep") ?? "0.1,0.2,0.4").split(",").map(Number).filter((x) => x > 0);
  const cell = (b: { n: number; winRate: number; wilsonLow: number }): string =>
    b.n === 0 ? "—".padStart(26) : `${(b.winRate * 100).toFixed(1)}% (n=${b.n}, ${(b.wilsonLow * 100).toFixed(1)}%)`.padStart(26);
  const out = targets.map((target, k) => {
    const report = analyzeBand(leadCandles!, targetCandles[k]!, params, fadeParams);
    console.log("\n" + formatBand(report, { lead, target, breakeven }));
    // Sensitivity: a result that only shows at one hand-picked setting is a fitted number.
    const sweep: { prox: number; tolPct: number; fade: unknown; solo: unknown }[] = [];
    console.log(`\n${target} sensitivity (win rate, n, 95% floor) — breakeven ${(breakeven * 100).toFixed(1)}%`);
    console.log(`  ${"near / tol".padEnd(14)}${"A: fade at retested low".padStart(26)}${"B: band rule alone".padStart(26)}`);
    for (const prox of proxes) {
      for (const tolPct of tols) {
        const r = analyzeBand(leadCandles!, targetCandles[k]!, { ...params, prox, tol: tolPct / 100 }, fadeParams);
        sweep.push({ prox, tolPct, fade: r.fade.retestedLow, solo: r.standalone.all });
        console.log(`  ${`${prox * 100}% / ${tolPct}%`.padEnd(14)}${cell(r.fade.retestedLow)}${cell(r.standalone.all)}`);
      }
    }
    return { target, report, sweep };
  });
  if (flags.get("json") === "true") {
    console.log("----- COPY BELOW (JSON) -----");
    console.log(JSON.stringify({ lead, days, breakeven, generated: new Date(end).toISOString(), results: out }));
    console.log("----- COPY ABOVE -----\n");
  }
}

function tradesPath(flags: Map<string, string>): string {
  return flags.get("journal") ?? process.env.PRDT_TRADES_PATH ?? "./data/prdt-trades.jsonl";
}

async function cmdLog(flags: Map<string, string>): Promise<void> {
  const store = new PrdtTradeStore(tradesPath(flags));
  const symbol = (flags.get("symbol") ?? "BTCUSDT").toUpperCase();
  const dirRaw = (flags.get("dir") ?? "").toUpperCase();
  const dir = (dirRaw === "UP" || dirRaw === "DOWN" ? dirRaw : null) as Dir | null;
  const entry = Number(flags.get("entry"));
  const expiryMin = Number(flags.get("expiry") ?? 15);
  const wall = flags.get("wall") ? Number(flags.get("wall")) : undefined;
  const ts = flags.get("time") ? Date.parse(flags.get("time")!) : Date.now();
  const note = flags.get("note");

  if (!dir) throw new Error("log: --dir UP|DOWN is required");
  if (!Number.isFinite(entry) || entry <= 0) throw new Error("log: --entry <price> is required (a positive number)");
  if (!Number.isFinite(expiryMin) || expiryMin <= 0) throw new Error("log: --expiry <minutes> must be a positive number");
  if (!Number.isFinite(ts)) throw new Error("log: --time must be a UTC ISO timestamp, e.g. 2026-07-27T15:30:00Z");

  const trade: PrdtTrade = { id: String(ts), ts, symbol, dir, entry, expiryMin, wall, note };
  store.append(trade);
  console.log(
    `[log] recorded ${symbol} ${dir} @ ${entry} · ${expiryMin}m` +
      (wall ? ` · wall ${wall}` : "") +
      ` · ${new Date(ts).toISOString()}`
  );
}

/** Rising vs lower volume day: the entry day's daily volume vs its trailing
 *  20-day average. Best-effort — "unknown" when the daily history is thin. */
async function volDayFor(t: PrdtTrade): Promise<VolDay> {
  try {
    const daily = await fetchHistory({ symbol: t.symbol, interval: "1d", count: 25, endTime: t.ts });
    if (daily.length < 6) return "unknown";
    const today = daily[daily.length - 1]!.volume;
    const prior = daily.slice(0, -1).slice(-20);
    const avg = prior.reduce((a, c) => a + c.volume, 0) / prior.length;
    return today >= avg ? "rising" : "lower";
  } catch {
    return "unknown";
  }
}

async function cmdAutopsy(flags: Map<string, string>): Promise<void> {
  const store = new PrdtTradeStore(tradesPath(flags));
  const trades = store.readAll();
  if (trades.length === 0) {
    console.log("[autopsy] no trades logged yet — record one with `bot:log -- --dir UP --entry <p> --expiry 15 --wall <level>`.");
    return;
  }

  const BASELINE_MIN = 20; // minutes of pre-entry tape for the volume baseline
  const results: TradeResult[] = [];
  for (const t of trades) {
    try {
      // One fetch spanning [entry - baseline, entry + expiry]: the pre-entry bars
      // set the volume baseline, the entry bar its spike/quiet, the rest the path.
      const bars = await fetchKlines({
        symbol: t.symbol,
        interval: "1m",
        startTime: t.ts - BASELINE_MIN * 60_000,
        limit: BASELINE_MIN + t.expiryMin + 2,
      });
      const pre = bars.filter((c) => c.openTime < t.ts);
      const path = bars.filter((c) => c.openTime >= t.ts);
      const baselineAvg = pre.length ? pre.reduce((a, c) => a + c.volume, 0) / pre.length : 0;
      const entryVolume = path[0]?.volume ?? 0;
      const entryVol = classifyVolume(entryVolume, baselineAvg);
      const volDay = await volDayFor(t);
      results.push(evaluateTrade(t, path, volDay, entryVol));
    } catch (err) {
      console.error(`[autopsy] ${t.id} (${t.symbol}) failed: ${(err as Error).message}`);
    }
  }
  if (results.length === 0) {
    console.log("[autopsy] no trades could be scored (feed unavailable?).");
    return;
  }

  const p1 = (x: number) => `${(x * 100).toFixed(1)}%`;
  console.log(`\n═══════════ PRDT trade autopsy · ${results.length} trade(s) ═══════════`);
  for (const r of results) {
    const tags = [
      r.result,
      `${p1(r.timeInLossPct)} in loss`,
      r.wonUgly ? "won-ugly" : "",
      r.lostPretty ? "lost-pretty" : "",
      r.couldShorten ? (r.shortestWinMin !== null ? `shorten→${r.shortestWinMin}m` : "could-shorten") : "",
      r.reaction !== "n/a" ? r.reaction : "",
    ].filter(Boolean);
    console.log(
      `\n  ${r.dir} @ ${r.entry} · ${r.expiryMin}m · ${r.session} · day:${r.volDay} · entry-vol:${r.entryVol}` +
        `\n    settle ${r.settle ?? "—"} → ${tags.join(" · ")}` +
        `\n    MFE +${p1(r.maxFavorablePct)}${r.peakProfitMin !== null ? ` @${r.peakProfitMin}m` : ""} · MAE ${p1(r.maxAdversePct)}`
    );
  }

  const a = aggregate(results);
  const line = (label: string, m: Record<string, { n: number; wins: number; rate: number }>) => {
    const parts = Object.entries(m).map(([k, b]) => `${k} ${b.wins}/${b.n} (${p1(b.rate)})`);
    return parts.length ? `  ${label}: ${parts.join(" · ")}` : "";
  };
  console.log(
    `\n─────────── Aggregate ───────────\n` +
      `  Record: ${a.wins}W-${a.losses}L${a.pushes ? `-${a.pushes}P` : ""}${a.open ? ` (${a.open} open)` : ""} · win rate ${p1(a.winRate)} (breakeven ~52.6%)\n` +
      `  Could've shortened: ${a.couldShorten}/${a.n} · won ugly: ${a.wonUgly} · lost pretty: ${a.lostPretty}\n` +
      [
        line("By direction", a.byDir),
        line("By session", a.bySession),
        line("By expiry", a.byExpiry),
        line("By reaction", a.byReaction),
        line("By vol day", a.byVolDay),
        line("By entry vol", a.byEntryVol),
      ].filter(Boolean).join("\n") +
      `\n═════════════════════════════════`
  );
  if (flags.get("json") === "true") {
    console.log("\n----- COPY BELOW (JSON) -----");
    console.log(JSON.stringify({ results, aggregate: a }));
    console.log("----- COPY ABOVE -----");
  }
}

async function cmdReport(): Promise<void> {
  const cfg = loadConfig();
  const journal = new JsonlJournal(cfg.journalPath);
  const events = await journal.readAll();
  const report = buildReport(events, cfg.payout);
  console.log("\n" + formatReport(report));
}

/** Running inside a GitHub Actions runner — where config comes from repository
 *  secrets and variables, not from a .env file that was never checked in. */
function inGithubActions(): boolean {
  return process.env.GITHUB_ACTIONS === "true";
}

/**
 * Follow a trader's X posts and page you when he opens a position, so you can
 * put on the same direction for your own horizon. It never trades.
 */
async function cmdFollow(flags: Map<string, string>): Promise<void> {
  const cfg = loadConfig();
  const dispatcher = buildDispatcher(cfg);

  const loop = followConfigFromEnv({
    ...(flags.get("handle") ? { handle: flags.get("handle")!.replace(/^@/, "") } : {}),
  });
  if (flags.get("horizon")) loop.params.horizonHours = Number(flags.get("horizon"));
  if (flags.get("floor")) loop.params.entryFloor = Number(flags.get("floor"));
  if (flags.get("poll")) loop.pollSeconds = Number(flags.get("poll"));

  for (const w of venueWarnings(loop)) console.log(`[follow] ${w}`);
  console.log(
    `[follow] ${loop.params.venue.name} breakeven ${(breakevenWinRate(loop.params.venue) * 100).toFixed(1)}%` +
      ` — he has to beat that for copying him to make money`
  );

  // --test: prove the wiring end-to-end (parse → format → your phone) with a
  // canned call, no provider credits spent and no waiting for him to post.
  if (flags.get("test") === "true") {
    const channels = dispatcher.channelNames;
    console.log(`\n[follow] active alert channels: [${channels.join(", ")}]`);
    if (!channels.includes("telegram")) {
      // Name the right place to put them. Run from a workflow, ".env" is
      // advice for a file that isn't there and will never be read — the
      // runner takes repository secrets.
      console.log(
        "[follow] ⚠️  Telegram is NOT configured — this will only print here, not reach your phone.\n" +
          (inGithubActions()
            ? "          Add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID as repository SECRETS\n" +
              "          (Settings → Secrets and variables → Actions), then re-run this workflow."
            : "          Add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to apps/prdt-bot/.env, then re-run.")
      );
    }
    const sig = sampleSignal(loop.handle);
    await dispatcher.dispatch({
      symbol: sig.call.symbol,
      timeframeMin: loop.params.horizonHours * 60,
      direction: "UP",
      confidence: sig.call.confidence,
      entryPrice: 0,
      reason: formatSignal(sig, loop.params, {
        price: 93_000,
        pair: "BTCUSDT",
        levels: [],
        nodes: [{ price: 92_380, share: 0.18 }],
      }),
      strategy: `follow:${loop.handle}`,
      live: false,
      ts: Date.now(),
      kind: "info",
    });
    return;
  }

  // A scheduled tick with no key configured yet: say so and exit 0, the same
  // way poswatch no-ops when no position is armed. The cron fires every 15
  // minutes, so throwing here would mean ~96 failed runs a day, each emailing
  // the repo owner about a setup step rather than a fault. A manual run still
  // errors, because there the missing key IS the thing you want to be told.
  if (flags.get("once") === "true" && !flags.get("fixture")) {
    const kind = (process.env.XSOURCE ?? "thirdparty").toLowerCase();
    if (kind === "thirdparty" && (process.env.XAPI_KEY ?? "").trim() === "") {
      console.log(
        `[follow] not configured — no XAPI_KEY, so there is nothing to poll. Skipping.\n` +
          `         ${inGithubActions() ? "Add it under Settings → Secrets and variables → Actions." : "Add it to apps/prdt-bot/.env."}`
      );
      return;
    }
  }

  // --fixture replays posts from a file: how you check the parser against
  // something he actually wrote without touching the provider.
  const source = flags.get("fixture") ? new FileTweetSource(flags.get("fixture")!) : sourceFromEnv();

  const watcher = new TraderFollowWatcher(loop, source, dispatcher);
  if (flags.get("once") === "true") {
    await watcher.runOnce();
    return;
  }
  process.on("SIGINT", () => watcher.stop());
  await watcher.start();
}

/**
 * Score the follow journal: does copying him actually clear the venue's
 * breakeven? Outcomes are recomputed from price on every run, never stored.
 */
async function cmdFollowReport(flags: Map<string, string>): Promise<void> {
  const loop = followConfigFromEnv();
  const path = flags.get("journal") ?? loop.journalPath;
  if (!path) {
    console.log("No journal path configured — set X_JOURNAL_PATH to record calls.");
    return;
  }

  const calls = new FollowJournal(path).readAll();
  if (calls.length === 0) {
    console.log(
      `No calls journaled yet at ${path}.\n` +
        `Run \`npm run bot:follow -- --once\` a few times; every alert it surfaces is recorded here.`
    );
    return;
  }

  const report = await scoreCalls(calls, loop.params.venue, Date.now(), makePriceAt(), {
    // --all scores calls you couldn't execute too, which measures his calling
    // rather than your P&L. Useful for judging him, not for judging the copy.
    tradeableOnly: flags.get("all") !== "true",
    staleMin: loop.params.staleMin,
  });
  console.log("\n" + formatFollowReport(report) + "\n");
}

async function main(): Promise<void> {
  const [, , cmd, ...rest] = process.argv;
  const flags = parseFlags(rest);
  switch (cmd) {
    case "backtest":
      await cmdBacktest(flags);
      break;
    case "profile":
      await cmdProfile(flags);
      break;
    case "sweep":
      await cmdSweep(flags);
      break;
    case "run":
      await cmdRun();
      break;
    case "watch":
      await cmdWatch(flags);
      break;
    case "check":
      await cmdCheck(flags);
      break;
    case "regime":
      await cmdRegime(flags);
      break;
    case "track":
      await cmdTrack(flags);
      break;
    case "poswatch":
      await cmdPosWatch(flags);
      break;
    case "vprofile":
      await cmdVprofile(flags);
      break;
    case "leadlag":
      await cmdLeadLag(flags);
      break;
    case "fade":
      await cmdFade(flags);
      break;
    case "fadewatch":
      await cmdFadeWatch(flags);
      break;
    case "aave":
      await cmdAave(flags);
      break;
    case "imbalance":
      await cmdImbalance(flags);
      break;
    case "band":
      await cmdBand(flags);
      break;
    case "updown":
      await cmdUpDown(flags);
      break;
    case "vabreak":
      await cmdVaBreak(flags);
      break;
    case "fadejournal":
      await cmdFadeJournal(flags);
      break;
    case "postexpiry":
      await cmdPostExpiry(flags);
      break;
    case "hedge":
      await cmdHedge(flags);
      break;
    case "middle":
      await cmdMiddle(flags);
      break;
    case "speedspam":
      await cmdSpeedSpam(flags);
      break;
    case "speedbursts":
      await cmdSpeedBursts(flags);
      break;
    case "pancakebursts":
      await cmdPancakeBursts(flags);
      break;
    case "pivotfollow":
      await cmdPivotFollow(flags);
      break;
    case "log":
      await cmdLog(flags);
      break;
    case "autopsy":
      await cmdAutopsy(flags);
      break;
    case "follow":
      await cmdFollow(flags);
      break;
    case "followreport":
      await cmdFollowReport(flags);
      break;
    case "report":
      await cmdReport();
      break;
    default:
      console.log(
        `PeeperBot — PRDT Pro signal & backtest engine\n\n` +
          `Usage:\n` +
          `  peeperbot backtest [--symbol BTCUSDT] [--candles 5000] [--strategy NAME] [--stride N]\n` +
          `                     [--fixture path.json] [--signal COREUSDT | --signal-fixture path.json]\n` +
          `  peeperbot profile  [--symbol BTCUSDT] [--candles 20000] [--min-z 2.0] [--fixture path.json]\n` +
          `                     # measure spike→pullback behavior per vol regime (tunes spike-fade)\n` +
          `  peeperbot sweep    [--windows 5,10,15,20,30] [--symbol BTCUSDT] [--candles 20000] [--signal COREUSDT]\n` +
          `                     # backtest across expiry windows to pick the best (no-lookahead)\n` +
          `                     # add --no-overlap (live-faithful) and/or --side UP|DOWN (one side only)\n` +
          `  peeperbot run       # live signal/alert loop (dry-run unless LIVE_TRADING=true)\n` +
          `  peeperbot watch     # CORE-bottom watch: alert to hunt a BTC reversal when CORE nears its 6-mo floor\n` +
          `  peeperbot check     [--symbol BTCUSDT] [--side UP|DOWN]  # "am I chasing?" — pre-entry timing mirror\n` +
          `  peeperbot regime    # macro monitor: BrokerForce regime shifts + new Core/BTC/ratio highs & lows\n` +
          `  peeperbot track     --symbol HYPEUSDT --side short --entry 59.0 --time 2026-07-25T12:00:00Z [--days 7]\n` +
          `                     # forward "does price pin to my level?" test — your trade vs a random-entry control\n` +
          `  peeperbot poswatch  --symbol BTCUSDT --side short --entry 64487 --limits 65780,66500,68000 --stop 69100\n` +
          `                     # alert when price heads back into your position/limit zone (add --test to ping now)\n` +
          `                     # + profit give-back guard: --breakeven 64487 --profit 0.25 --giveback 0.5\n` +
          `  peeperbot vprofile  [--symbol BTCUSDT] [--top 3]   # major volume nodes on 15m/4h/1d (JSON out)\n` +
          `  peeperbot log       --dir UP|DOWN --entry 64364 --expiry 15 [--wall 64364] [--symbol BTCUSDT] [--time <UTC>]\n` +
          `                     # journal a PRDT trade you took (outcome is recomputed later, never stored)\n` +
          `  peeperbot autopsy   [--json]   # score every logged trade: win/loss, %-in-loss, shorten?, pivot/breakout,\n` +
          `                     #             session, vol-day + aggregate win rate sliced by each\n` +
          `  peeperbot follow    [--handle ChentoTrades] [--horizon 12] [--floor 0.6] [--poll 120]\n` +
          `                     # watch a trader's X posts; page you when he opens a position, with the\n` +
          `                     # levels he named placed against price + the high-volume shelves.\n` +
          `                     # --once for a cron tick · --test to ping your phone · --fixture f.json to replay\n` +
          `  peeperbot leadlag   [--lead COREUSDT] [--follow BTCUSDT] [--days 60] [--skip-days N] [--window 30] [--min-move 1]\n` +
          `                     #   [--invert-lead]\n` +
          `                     # backtest: lead asset moves → does BTC follow one window later? (+BTC pivot filter)\n` +
          `  peeperbot fade      [--lead COREUSDT] [--target BTCUSDT,ETHUSDT] [--days 180] [--side dump|pump|both]\n` +
          `                     #   [--window 30] [--hold 30] [--lead-move 1.5] [--own-move 0.15] [--skip-days 0] [--invert-lead]\n` +
          `                     # backtest: lead + major dumped together → bet the major bounces\n` +
          `  peeperbot middle    [--days 540] [--skip-days N] [--target BTCUSDT,ETHUSDT] [--entries fade,clock]\n` +
          `  peeperbot fadejournal --logs DIR [--out reports/fade-journal-rebuilt.jsonl]\n` +
          `  peeperbot fadejournal --merge reports/fade-journal-rebuilt.jsonl [--into data/fade-journal.jsonl]\n` +
          `  peeperbot postexpiry [--days 540] [--skip-days N] [--target BTCUSDT,ETHUSDT] [--logs DIR]\n` +
          `  peeperbot hedge     [--days 540] [--skip-days N] [--target BTCUSDT,ETHUSDT] [--h 0,0.25,0.5,1,2,5] [--lev 5,10,25,50,100,400]\n` +
          `                     # research: a leveraged perp opposite each fade call, closed at expiry — does it help?\n` +
          `  peeperbot band     [--days 540] [--prox 0.2] [--tol 0.2] [--hours 24] [--hold 30]\n` +
          `                     # does the closer, retested 24h band edge pick the trade? (filter on fades + standalone)\n` +
          `  peeperbot imbalance [--status | --once | --test] [--target BTCUSDT,ETHUSDT]\n` +
          `                     # 4h/daily imbalance callout (max one per 24h; also runs inside fadewatch)\n` +
          `  peeperbot aave     --address 0x… [--chain arbitrum,base] [--status | --once | --test] [--interval 5]\n` +
          `                     # Aave health-factor alerts (read-only: public address, no keys)\n` +
          `  peeperbot fadewatch [--target BTCUSDT,ETHUSDT] [--for 350] [--max-late 120]\n` +
          `                     # live: ping Telegram at the 5m close when CORE + BTC/ETH dumped together (bet UP 30m).\n` +
          `                     # --test to ping your phone · --report to score past alerts · --once for one check\n` +
          `                     # reply won / lost / missed to an alert in Telegram to log your own result\n` +
          `                     # after each call settles it replies with a review (clean win … complete blowout)\n` +
          `                     # --review grades past settled calls without messaging\n` +
          `                     # --report --shadow adds the shadow rules (quiet otherwise)\n` +
          `  peeperbot pivotfollow [--lead COREUSDT] [--follow BTCUSDT,ETHUSDT] [--days 60] [--wait 30] [--hold 35] [--dir up|down]\n` +
          `                     #   [--session london|ny|asia] [--skip-days 180]\n` +
          `                     # backtest: lead asset prints a pivot → wait → hold BTC/ETH the same way\n` +
          `  peeperbot followreport [--all] [--journal path.jsonl]\n` +
          `                     # did copying him clear your venue's breakeven? win rate vs the fee-adjusted\n` +
          `                     # bar, sliced by asset / timeliness / parse confidence. --all includes calls\n` +
          `                     # you couldn't execute (judges him, not your P&L)\n` +
          `  peeperbot report    # performance report from the journal\n\n` +
          `Strategies: ${listStrategies().join(", ")}\n`
      );
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
