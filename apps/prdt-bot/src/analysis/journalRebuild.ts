// Rebuild the fade-watch alert journal (data/fade-journal.jsonl) from GitHub
// Actions job logs. The live journal is carried between jobs by actions/cache,
// and cache misses (2026-11-13, -14, -23) wiped it; the job logs kept every
// alert. Research/repair only: this writes a file, it never sends anything.
//
// Each alert in a log gives the send time, symbol, bet, hold and a displayed
// price (rounded to the dollar in the newer format). Everything else is
// recomputed the way the watcher computed it, from the same 5m feed:
//   barClose     = close time of the 5m bar the alert was sent after
//   signalClose  = that bar's close; leadPct / ownPct over the 30m window
//   alertPrice   = the logged price. The watcher takes the last candle it fetched,
//                  which a few seconds after the close is the NEW bar, so this is
//                  the live price just after the close, not the bar close. The old
//                  format logs it exactly; the new one rounds to the dollar
//                  (±0.5), so `roundingMargin` says how far off it can be.
//   band         = only for alerts whose log shows the 24h-band check ran
//   confirm      = the MSTR move as logged (2 decimals), "no data" → null
// Telegram message ids are not in the logs, so they are left out.

import type { Candle } from "../feed/binance.js";
import type { Dir } from "./prdtJournal.js";
import type { BandParams } from "./band.js";
import { bandReading, evaluateFadeSignal, type FadeCall } from "../watch/fadeWatch.js";
import type { FadeParams } from "./fade.js";

const BAR = 5 * 60_000;
const LOG_TS = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s?(.*)$/;
const NEW_ALERT = /🔔 ([A-Z0-9]+) — bet (UP|DOWN), (\d+) min @ ([\d,.]+)/;
const OLD_HEAD = /🔔 PeeperBot SIGNAL/;
const OLD_BODY = /^([A-Z0-9]+) · (\d+)m · (UP|DOWN) @ ([\d.]+)/;
const CONFIRM_LINE = /^\[fadewatch\] ([A-Z0-9]+): ([A-Z0-9]+) (no data|[+−-]?[\d.]+%) over the window/;
const BAND_LINE = /^\[fadewatch\] ([A-Z0-9]+): (?:\d+% up the 24h range|24h band unknown)/;
/** Lines this close to the alert (either side) belong to it. */
const NEAR_MS = 15_000;

export interface LoggedAlert {
  symbol: string;
  bet: Dir;
  holdMin: number;
  sentAt: number;
  /** The price as displayed in the alert. */
  shownPrice: number;
  /** true = the old format, whose price is exact; false = rounded to the dollar. */
  exactPrice: boolean;
  /** As logged; undefined = no confirm line (alerted before Peeper 1.02). */
  confirm?: { symbol: string; pct: number | null };
  /** The 24h-band check ran for this alert. */
  bandChecked: boolean;
}

const sym = (s: string): string => (s.endsWith("USDT") ? s : `${s}USDT`);

/** Every real (non-test) alert in one job log, with the lines logged around it. */
export function parseLoggedAlerts(text: string): LoggedAlert[] {
  const lines = text.split(/\r?\n/).map((l) => {
    const m = LOG_TS.exec(l);
    return m === null ? { ts: NaN, body: l } : { ts: Date.parse(m[1]!), body: m[2]! };
  });
  const out: LoggedAlert[] = [];
  for (let k = 0; k < lines.length; k++) {
    const { ts, body } = lines[k]!;
    if (!Number.isFinite(ts)) continue;
    let a: Omit<LoggedAlert, "bandChecked" | "confirm"> | null = null;
    let bodyLine = k;
    const n = NEW_ALERT.exec(body);
    if (n !== null) {
      a = { symbol: sym(n[1]!), bet: n[2] as Dir, holdMin: Number(n[3]), sentAt: ts, shownPrice: Number(n[4]!.replace(/,/g, "")), exactPrice: false };
    } else if (OLD_HEAD.test(body)) {
      const b = OLD_BODY.exec(lines[k + 1]?.body ?? "");
      if (b === null) continue;
      a = { symbol: b[1]!, holdMin: Number(b[2]), bet: b[3] as Dir, sentAt: ts, shownPrice: Number(b[4]), exactPrice: true };
      bodyLine = k + 1;
    }
    if (a === null || !(a.shownPrice > 0)) continue;
    if (lines.slice(bodyLine + 1, bodyLine + 4).some((l) => /TEST/.test(l.body))) continue;
    let confirm: LoggedAlert["confirm"];
    let bandChecked = false;
    for (let j = Math.max(0, k - 12); j < Math.min(lines.length, k + 14); j++) {
      const l = lines[j]!;
      if (!Number.isFinite(l.ts) || Math.abs(l.ts - ts) > NEAR_MS) continue;
      const c = CONFIRM_LINE.exec(l.body);
      if (c !== null && c[1] === a.symbol && j > k) {
        confirm = { symbol: c[2]!, pct: c[3] === "no data" ? null : Number(c[3]!.replace("−", "-").replace("%", "")) / 100 };
      }
      const bl = BAND_LINE.exec(l.body);
      if (bl !== null && bl[1] === a.symbol && j < k) bandChecked = true;
    }
    out.push({ ...a, ...(confirm === undefined ? {} : { confirm }), bandChecked });
  }
  return out;
}

/** Same symbol, same 5m bar = the same call (overlapping jobs); keep the first send. */
export function dedupeLogged(alerts: readonly LoggedAlert[]): LoggedAlert[] {
  const seen = new Map<string, LoggedAlert>();
  for (const a of alerts) {
    const key = `${a.symbol}|${Math.floor(a.sentAt / BAR)}`;
    const prev = seen.get(key);
    if (prev === undefined || a.sentAt < prev.sentAt) seen.set(key, a);
  }
  return [...seen.values()].sort((x, y) => x.sentAt - y.sentAt || x.symbol.localeCompare(y.symbol));
}

export interface RebuildIssue {
  symbol: string;
  sentAt: number;
  issue: string;
}

export interface RebuildResult {
  calls: FadeCall[];
  issues: RebuildIssue[];
}

/** How far the journaled alert price can be from the real one (dollar rounding in the new format). */
export const roundingMargin = (c: { alertPrice: number }): number => (Number.isInteger(c.alertPrice) ? 0.5 : 0);

/**
 * Turn logged alerts into journal rows using the 5m feed. A call whose setup
 * the feed does not reproduce is still written (it was sent) but listed in
 * `issues`.
 */
export function rebuildCalls(
  alerts: readonly LoggedAlert[],
  lead: readonly Candle[],
  targets: Readonly<Record<string, readonly Candle[]>>,
  opts: { leadSymbol: string; params: FadeParams; band: BandParams }
): RebuildResult {
  const calls: FadeCall[] = [];
  const issues: RebuildIssue[] = [];
  for (const a of alerts) {
    const tgt = targets[a.symbol];
    const flag = (issue: string): void => {
      issues.push({ symbol: a.symbol, sentAt: a.sentAt, issue });
    };
    if (tgt === undefined) {
      flag("no price data for this symbol");
      continue;
    }
    const barClose = Math.floor(a.sentAt / BAR) * BAR - 1;
    // Only bars that had closed when the alert went out.
    const sig = evaluateFadeSignal(lead, tgt, opts.params, barClose + 1);
    const bar = tgt.find((c) => c.closeTime === barClose);
    const leadBar = lead.find((c) => c.closeTime === barClose);
    const w = opts.params.windowBars * BAR;
    const prior = tgt.find((c) => c.closeTime === barClose - w);
    const leadPrior = lead.find((c) => c.closeTime === barClose - w);
    if (bar === undefined || leadBar === undefined || prior === undefined || leadPrior === undefined) {
      flag("the feed has no bar at this close or 30m before");
      continue;
    }
    if (sig === null || sig.barClose !== barClose || sig.bet !== a.bet) flag("the feed does not reproduce this setup (sent anyway)");
    const signalClose = bar.close;
    const alertPrice = a.shownPrice;
    const band = a.bandChecked ? bandReading(tgt, barClose, opts.band) : undefined;
    calls.push({
      ts: a.sentAt,
      symbol: a.symbol,
      lead: opts.leadSymbol,
      bet: a.bet,
      barClose,
      lateSec: Math.max(0, Math.round((a.sentAt - barClose) / 1000)),
      signalClose,
      alertPrice,
      settleAt: a.sentAt + a.holdMin * 60_000,
      holdMin: a.holdMin,
      leadPct: leadBar.close / leadPrior.close - 1,
      ownPct: signalClose / prior.close - 1,
      ...(a.confirm === undefined ? {} : { confirm: a.confirm }),
      ...(band === undefined ? {} : { band }),
    });
  }
  return { calls, issues };
}

/** One JSON object per line, as FadeJournal writes it. */
export function toJsonl(calls: readonly FadeCall[]): string {
  return calls.map((c) => JSON.stringify(c)).join("\n") + (calls.length > 0 ? "\n" : "");
}

export interface JournalMerge {
  text: string;
  kept: number;
  added: number;
  /** Rebuilt rows skipped because the live journal already has that call. */
  alreadyThere: number;
}

const keyOf = (o: { symbol?: unknown; barClose?: unknown }): string | null =>
  typeof o.symbol === "string" && typeof o.barClose === "number" ? `${o.symbol}@${o.barClose}` : null;

/**
 * Add rebuilt calls to the live journal without touching it: every live line is
 * kept byte for byte (Telegram ids, exact prices). A rebuilt row is added only
 * when no live row has its call key (symbol@barClose, the key replies and
 * reviews use). The result is in time order. Idempotent: merging twice adds nothing.
 */
export function mergeJournal(liveText: string, rebuiltText: string): JournalMerge {
  const rows: { line: string; t: number; i: number }[] = [];
  const have = new Set<string>();
  let i = 0;
  for (const raw of liveText.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    let t = Number.POSITIVE_INFINITY;
    try {
      const o = JSON.parse(line) as { ts?: unknown; symbol?: unknown; barClose?: unknown };
      const k = keyOf(o);
      if (k !== null) have.add(k);
      if (typeof o.ts === "number") t = o.ts;
    } catch {
      // A corrupt live line is kept as is (FadeJournal skips it on read).
    }
    rows.push({ line, t, i: i++ });
  }
  const kept = rows.length;
  let added = 0;
  let alreadyThere = 0;
  for (const raw of rebuiltText.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    const o = JSON.parse(line) as { ts: number; symbol?: unknown; barClose?: unknown };
    const k = keyOf(o);
    if (k === null) throw new Error(`rebuilt row without symbol/barClose: ${line.slice(0, 80)}`);
    if (have.has(k)) {
      alreadyThere++;
      continue;
    }
    have.add(k);
    rows.push({ line, t: o.ts, i: i++ });
    added++;
  }
  rows.sort((a, b) => a.t - b.t || a.i - b.i);
  return { text: rows.length === 0 ? "" : rows.map((r) => r.line).join("\n") + "\n", kept, added, alreadyThere };
}
