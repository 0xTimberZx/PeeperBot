// Dry-run Speed Markets bot: every "one wallet losing on one side" alert is
// paper-traded on the spot, never skipped and never delayed. Two paper bets per
// alert, one WITH the losing wallet's side and one AGAINST it, each 30 minutes,
// entered at the OKX price when the alert goes out and settled on the OKX price
// at expiry (flat loses). Nothing is ever sent to a chain: there is no wallet,
// no key and no transaction code here.
//
// Payout: a win pays 2x the buy-in, but ~13.5% of fees are added on top
// (LP fee ~11.5% + safe box 2%, read from the contract 2026-12-25), so a
// 30-minute bet returns ~1.76x what you spend: breakeven ~56.7%.
// The live gate: 50+ settled paper bets with the 95% Wilson floor above that. Meeting it only says so; going live is the
// owner's call and needs separate code that does not exist.

import { wilson } from "./postExpiry.js";

export type PaperRule = "with" | "against";
export type PaperTrigger = "running" | "settled";

export interface PaperBet {
  id: string;
  asset: string;
  rule: PaperRule;
  trigger: PaperTrigger;
  side: "UP" | "DOWN";
  at: number;
  expiry: number;
  entry: number;
  exit?: number;
  won?: boolean;
}

export const PAPER_HORIZON_MS = 30 * 60_000;
export const PAPER_PAYOUT = 1.76;
export const PAPER_BREAKEVEN = 1 / PAPER_PAYOUT;
export const GATE_MIN = 50;

/** The two paper bets for one alert. */
export function paperBets(o: { asset: string; side: "UP" | "DOWN"; trigger: PaperTrigger; at: number; entry: number }): PaperBet[] {
  const other = o.side === "UP" ? "DOWN" : "UP";
  return (["with", "against"] as PaperRule[]).map((rule) => ({
    id: `${o.at}:${rule}`,
    asset: o.asset,
    rule,
    trigger: o.trigger,
    side: rule === "with" ? o.side : other,
    at: o.at,
    expiry: o.at + PAPER_HORIZON_MS,
    entry: o.entry,
  }));
}

/** Settle a bet at the exit price. Flat loses. */
export function settlePaper(b: PaperBet, exit: number): PaperBet {
  return { ...b, exit, won: b.side === "UP" ? exit > b.entry : exit < b.entry };
}

export interface PaperLine {
  n: number;
  wins: number;
  rate: number;
  floor: number;
  /** Profit in stakes at PAPER_PAYOUT: win +0.76, loss −1. */
  pnl: number;
  gate: boolean;
}

export function paperLine(bets: readonly PaperBet[]): PaperLine {
  const done = bets.filter((b) => b.won !== undefined);
  const wins = done.filter((b) => b.won).length;
  const w = wilson(wins, done.length);
  return {
    n: done.length,
    wins,
    rate: w.p,
    floor: w.lo,
    pnl: wins * (PAPER_PAYOUT - 1) - (done.length - wins),
    gate: done.length >= GATE_MIN && w.lo > PAPER_BREAKEVEN,
  };
}

const pc = (x: number): string => `${(x * 100).toFixed(1)}%`;
const fmt = (label: string, l: PaperLine): string =>
  l.n === 0
    ? `  ${label}: nothing settled yet`
    : `  ${label}: ${l.wins} of ${l.n} won, ${pc(l.rate)} (95% floor ${pc(l.floor)}) · ${l.pnl >= 0 ? "+" : "−"}${Math.abs(l.pnl).toFixed(1)} stakes${l.gate ? " · ✅ gate met" : ""}`;

/** The record message. No wallets: only sides and times are stored. */
export function formatPaper(asset: string, bets: readonly PaperBet[]): string {
  const pending = bets.filter((b) => b.won === undefined).length;
  const by = (f: (b: PaperBet) => boolean): PaperLine => paperLine(bets.filter(f));
  const w = by((b) => b.rule === "with");
  const a = by((b) => b.rule === "against");
  const lines = [
    `🧪 Speed Markets dry-run bot · ${asset} · paper only, nothing placed`,
    `Every losing-wallet alert, two 30-minute paper bets at the alert price: one with the wallet, one against. Payout ${PAPER_PAYOUT}x after Speed Markets' ~13.5% fees (breakeven ${pc(PAPER_BREAKEVEN)}).`,
    fmt("With the wallet", w),
    fmt("Against the wallet", a),
    `  By trigger, with / against: early (still running) ${by((b) => b.trigger === "running" && b.rule === "with").n > 0 ? pc(by((b) => b.trigger === "running" && b.rule === "with").rate) : "–"} / ${by((b) => b.trigger === "running" && b.rule === "against").n > 0 ? pc(by((b) => b.trigger === "running" && b.rule === "against").rate) : "–"} · settled ${by((b) => b.trigger === "settled" && b.rule === "with").n > 0 ? pc(by((b) => b.trigger === "settled" && b.rule === "with").rate) : "–"} / ${by((b) => b.trigger === "settled" && b.rule === "against").n > 0 ? pc(by((b) => b.trigger === "settled" && b.rule === "against").rate) : "–"}`,
    pending > 0 ? `  ${pending} paper bet(s) still running.` : "",
    w.gate || a.gate
      ? `Gate met (${GATE_MIN}+ settled, floor above breakeven). It stays on paper: going live is your call, and needs a separate build.`
      : `Live gate: ${GATE_MIN}+ settled with the 95% floor above ${pc(PAPER_BREAKEVEN)}. Not met: stays on paper.`,
  ];
  return lines.filter((l) => l !== "").join("\n");
}

/** Monday 00:00 UTC of the week containing t: one record message per week. */
export const weekOf = (t: number): number => {
  const d = new Date(t);
  const day = (d.getUTCDay() + 6) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day);
};
