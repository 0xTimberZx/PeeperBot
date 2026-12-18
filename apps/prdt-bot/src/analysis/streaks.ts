// Winning and losing streaks of the bot's settled calls, price-scored, in the
// order they were sent (BTC and ETH calls count separately).
//
// A streak says nothing about the next call: each one is its own bet at
// roughly the live win rate. So the "about to break" highlight is shown only
// when a winning streak is unusually long for this bot — longer than nine in
// ten of its past ones — and it says plainly that the next call is no safer.

export interface StreakStats {
  /** Settled calls counted. */
  n: number;
  wins: number;
  /** The run the latest call is part of; null with no calls. */
  current: { won: boolean; length: number } | null;
  bestWin: number;
  worstLoss: number;
  /** Mean length of winning runs (finished ones plus the current one). */
  avgWin: number;
  avgLoss: number;
  /** Lengths of finished winning runs (the current one excluded). */
  finishedWinRuns: number[];
}

export function streakStats(results: readonly boolean[]): StreakStats {
  const runs: { won: boolean; length: number }[] = [];
  for (const r of results) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.won === r) last.length++;
    else runs.push({ won: r, length: 1 });
  }
  const win = runs.filter((r) => r.won).map((r) => r.length);
  const loss = runs.filter((r) => !r.won).map((r) => r.length);
  const mean = (xs: number[]): number => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);
  const current = runs[runs.length - 1] ?? null;
  const finished = runs.slice(0, -1).filter((r) => r.won).map((r) => r.length);
  return {
    n: results.length,
    wins: results.filter(Boolean).length,
    current: current === null ? null : { ...current },
    bestWin: Math.max(0, ...win),
    worstLoss: Math.max(0, ...loss),
    avgWin: mean(win),
    avgLoss: mean(loss),
    finishedWinRuns: finished,
  };
}

/** Fewest finished winning runs before the highlight is trusted. */
export const MIN_RUNS_FOR_HIGHLIGHT = 10;

/**
 * True when the current winning streak is longer than 9 in 10 of the bot's
 * finished ones (and at least 3 long): rare, and worth a caution.
 */
export function streakAtRisk(s: StreakStats): boolean {
  if (s.current === null || !s.current.won || s.current.length < 3) return false;
  if (s.finishedWinRuns.length < MIN_RUNS_FOR_HIGHLIGHT) return false;
  const shorter = s.finishedWinRuns.filter((l) => l < s.current!.length).length;
  return shorter / s.finishedWinRuns.length >= 0.9;
}

const pct = (x: number): string => `${(x * 100).toFixed(0)}%`;

/** The one-line highlight for an alert, or null when the streak isn't unusual. */
export function streakHighlight(s: StreakStats): string | null {
  if (!streakAtRisk(s)) return null;
  const longer = s.finishedWinRuns.filter((l) => l >= s.current!.length).length;
  const share = 1 - longer / s.finishedWinRuns.length;
  return (
    `🔥 ${s.current!.length} winning calls in a row — longer than ${pct(share)} of past streaks (best ${s.bestWin}). ` +
    `Streaks this long usually end soon, but not because of the streak: this call is still about a ${pct(s.wins / s.n)} bet like any other. Don't size up.`
  );
}

/** The /streak reply. */
export function formatStreaks(s: StreakStats, sinceTs: number | null): string {
  if (s.n === 0) return "📊 No settled calls yet, so no streaks to show.";
  const since = sinceTs === null ? "" : ` since ${new Date(sinceTs).toISOString().slice(0, 10)}`;
  const cur = s.current!;
  const lines = [
    `📊 Call streaks · ${s.n} settled calls${since} (BTC and ETH counted separately, scored from the price at each alert)`,
    `Current: ${cur.length} ${cur.won ? "win" : "loss"}${cur.length === 1 ? "" : cur.won ? "s" : "es"} in a row`,
    `Best winning streak: ${s.bestWin} · average: ${s.avgWin.toFixed(1)}`,
    `Longest losing run: ${s.worstLoss} · average: ${s.avgLoss.toFixed(1)}`,
    `Overall: ${s.wins} won of ${s.n} (${pct(s.wins / s.n)})`,
  ];
  const h = streakHighlight(s);
  if (h !== null) lines.push(h);
  return lines.join("\n");
}
