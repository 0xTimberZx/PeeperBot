import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePosition, checkPosition, roughLiq, PositionBook, pathGrade, targetOdds, type Position } from "./positions.js";
import { FadeWatcher, fadeWatchConfigFromEnv } from "./fadeWatch.js";
import { TelegramInbox } from "./fadeReplies.js";
import { AlertDispatcher } from "../alerts.js";
import type { Candle } from "../feed/binance.js";

const MIN = 60_000;
const T0 = Date.parse("2026-01-14T00:00:00Z");
const bar = (i: number, close: number, high = close, low = close): Candle => ({ openTime: T0 + i * MIN, open: close, high, low, close, volume: 1, closeTime: T0 + (i + 1) * MIN - 1 });
const open = (o: object) => ({ kind: "open", asset: "BTC", leverage: null, minutes: null, entry: null, ...o });

describe("reading a position message", () => {
  it.each([
    ["10x long", open({ side: "LONG", leverage: 10 })],
    ["Short 25x", open({ side: "SHORT", leverage: 25 })],
    ["took a 20 x short on ETH @ 3,400", open({ side: "SHORT", leverage: 20, asset: "ETH", entry: 3400 })],
    ["btc long 5x at 97.5k", open({ side: "LONG", leverage: 5, entry: 97500 })],
    ["10x long from 97000 sl 96000 tp 99k", open({ side: "LONG", leverage: 10, entry: 97000 })],
    ["down 30m", open({ side: "SHORT", minutes: 30 })],
    ["BTC up 1h", open({ side: "LONG", minutes: 60 })],
    ["eth put 2 hours", open({ side: "SHORT", minutes: 120, asset: "ETH" })],
    ["closed", { kind: "close", asset: null }],
    ["closed the eth", { kind: "close", asset: "ETH" }],
    ["positions?", { kind: "list" }],
  ])("%s", (text, want) => expect(parsePosition(text)).toEqual(want));
  it.each(["won", "lost", "missed", "✅", "won the 10x long", "long day today", "back in 30m", "down bad", "10x", "stopped out"])("leaves alone: %s", (t) => expect(parsePosition(t)).toBeNull());
  it.each(["10x long or short", "5000x long", "btc eth 10x long"])("asks about: %s", (t) => expect(parsePosition(t)!.kind).toBe("unclear"));
});

const pos = (o: Partial<Position> = {}): Position => ({ asset: "BTC", side: "LONG", leverage: 10, entry: 100_000, openedAt: T0, endsAt: null, checkedTo: T0, told: [], messageId: 7, ...o });

describe("following a position", () => {
  it("puts the rough liquidation level 1/leverage away", () => {
    expect(roughLiq(pos())).toBeCloseTo(90_000);
    expect(roughLiq(pos({ side: "SHORT", leverage: 25 }))).toBeCloseTo(104_000);
    expect(roughLiq(pos({ leverage: 1 }))).toBeNull();
  });
  it("warns once at halfway and once at 80%, on the wick, then stops at the level", () => {
    let r = checkPosition(pos(), [bar(0, 98_000)], T0 + MIN);
    expect(r.messages).toEqual([]);
    r = checkPosition(r.next, [bar(1, 98_000, 98_000, 95_000)], T0 + 2 * MIN);
    expect(r.messages[0]).toContain("50%");
    r = checkPosition(r.next, [bar(2, 95_000, 95_000, 94_500)], T0 + 3 * MIN);
    expect(r.messages).toEqual([]);
    r = checkPosition(r.next, [bar(3, 91_900)], T0 + 4 * MIN);
    expect(r.messages[0]).toContain("81%");
    r = checkPosition(r.next, [bar(4, 91_000, 91_000, 89_900)], T0 + 5 * MIN);
    expect([r.done, r.messages[0]!.startsWith("🛑")]).toEqual([true, true]);
  });
  it("scores a timed play at its end, and waits for the price", () => {
    const p = pos({ leverage: null, side: "SHORT", endsAt: T0 + 5 * MIN });
    expect(checkPosition(p, [bar(4, 99_000)], T0 + 5 * MIN).done).toBe(false);
    expect(checkPosition(p, [bar(5, 99_000)], T0 + 6 * MIN).messages[0]).toMatch(/^✅ BTC DOWN.*\+1\.00%/);
    expect(checkPosition(p, [bar(5, 100_000)], T0 + 6 * MIN).messages[0]).toMatch(/^❌.*flat/);
  });
  it("stops after 48 hours without word", () => {
    expect(checkPosition(pos(), [], T0 + 48 * 60 * MIN)).toMatchObject({ done: true });
  });
});

describe("position book", () => {
  it("logs, survives a restart, follows and closes", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "pos-")), "positions.json");
    let bars = [bar(0, 100_000)];
    const fetch = async () => bars;
    const a = new PositionBook(path, fetch);
    expect(await a.handle("nice weather", 1, T0)).toBeNull();
    expect(await a.handle("closed", 1, T0)).toBeNull(); // nothing open: left to the won / lost reader
    expect(await a.handle("10x short", 5, T0)).toMatch(/BTC SHORT 10x from 100,000[\s\S]*110,000/);
    expect(await a.handle("10x long @ 9700", 6, T0)).toContain("far from");
    const b = new PositionBook(path, fetch);
    expect(b.count).toBe(1);
    bars = [bar(1, 106_000)];
    expect(await b.check(T0 + 2 * MIN)).toMatchObject([{ replyTo: 5 }]);
    expect(await b.check(T0 + 3 * MIN)).toEqual([]);
    bars = [bar(3, 98_000)];
    expect(await b.handle("closed", 8, T0 + 4 * MIN)).toMatch(/\+2\.00% your way, about \+20\.0% on margin/);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual([]);
  });
});

describe("in the fade watch chat", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("answers the owner's position, ignores other chats, and prints none of it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pos-"));
    const cfg = { ...fadeWatchConfigFromEnv({ lead: "COREUSDT", breakeven: 0.526 }), statePath: join(dir, "s.json"), journalPath: join(dir, "j.jsonl"), outcomesPath: join(dir, "o.jsonl"), positionsPath: join(dir, "p.json") };
    const sent: { chat_id: string; text: string }[] = [];
    const up = (id: number, chat: string, text: string) => ({ update_id: id, message: { message_id: id, date: T0 / 1000, text, chat: { id: chat } } });
    vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { chat_id: string; text: string };
      if (url.endsWith("sendMessage")) sent.push(body);
      const result = url.endsWith("getUpdates") ? [up(1, "OWNER", "10x long"), up(2, "STRANGER", "20x short")] : { message_id: 1 };
      return { ok: true, status: 200, statusText: "OK", json: async () => ({ ok: true, result }) };
    });
    const printed: string[] = [];
    const spies = (["log", "error"] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a) => void printed.push(a.join(" "))));
    const w = new FadeWatcher(cfg, new AlertDispatcher([]), async () => [bar(0, 100_000)], new TelegramInbox("T", "OWNER", { attempts: 1, baseDelayMs: 0, sleep: async () => {} }));
    await w.checkReplies(0);
    spies.forEach((s) => s.mockRestore());
    expect(sent.map((s) => s.chat_id)).toEqual(["OWNER"]);
    expect(sent[0]!.text).toContain("BTC LONG 10x");
    expect(printed.join("\n")).not.toMatch(/10x|LONG|100,000/);
  });
});

describe("changing leverage on an open position", () => {
  it.each([
    ["reduced BTC leverage to 40x", { kind: "leverage", asset: "BTC", leverage: 40 }],
    ["decreased to 40", { kind: "leverage", asset: null, leverage: 40 }],
    ["Reduced lev 25x", { kind: "leverage", asset: null, leverage: 25 }],
    ["lowered eth leverage to 10", { kind: "leverage", asset: "ETH", leverage: 10 }],
  ])("%s", (text, want) => expect(parsePosition(text)).toEqual(want));

  it("moves the rough liquidation level and warns afresh against it", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "poslev-")), "positions.json");
    let bars: Candle[] = [bar(0, 100_000)];
    const book = new PositionBook(path, async () => bars);
    expect(await book.handle("decreased to 40", 1, T0)).toContain("No open leverage position");
    expect(await book.handle("btc 400x short", 2, T0)).toMatch(/100,250/); // 0.25% away
    bars = [bar(1, 100_200, 100_200)]; // 80% of the way at 400x
    expect((await book.check(T0 + 2 * MIN))[0]!.text).toContain("80%");
    expect(await book.handle("reduced BTC leverage to 40x", 3, T0 + 2 * MIN)).toMatch(/400x → 40x[\s\S]*102,500 \(a 2\.5% move/);
    bars = [bar(2, 101_300, 101_300)]; // 52% of the way to the new level: halfway warning again
    expect((await book.check(T0 + 3 * MIN))[0]!.text).toMatch(/BTC SHORT 40x[\s\S]*102,500/);
    expect(JSON.parse(readFileSync(path, "utf8"))[0]).toMatchObject({ leverage: 40 });
  });
});

describe("cover idea for high-leverage positions", () => {
  it("warns at 20/50/80% from 80x up, and suggests a cover bet only while no timed bet is open", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "poscover-")), "positions.json");
    let bars: Candle[] = [bar(0, 100_000)];
    const book = new PositionBook(path, async () => bars);
    expect(await book.handle("btc 100x long", 1, T0)).toMatch(/99,000[\s\S]*20%, halfway and at 80%/);
    bars = [bar(1, 99_750, 99_750, 99_750)]; // 25% of the way to 99,000
    const a = await book.check(T0 + 2 * MIN);
    expect(a).toHaveLength(1);
    expect(a[0]!.text).toMatch(/25% of the way[\s\S]*DOWN bet of 1–4h from 99,750[\s\S]*Untested/);
    bars = [bar(2, 99_700, 99_700, 99_700)]; // still under 50%: nothing new
    expect(await book.check(T0 + 3 * MIN)).toEqual([]);
    // A timed bet is now open: warnings keep coming, the cover idea stops.
    expect(await book.handle("down 2h", 2, T0 + 3 * MIN)).toContain("Logged");
    bars = [bar(3, 99_450, 99_450, 99_450)]; // 55%
    const b = await book.check(T0 + 4 * MIN);
    expect(b.map((m) => m.text).join("\n")).toMatch(/55% of the way/);
    expect(b.map((m) => m.text).join("\n")).not.toContain("cover");
  });

  it("keeps 20% quiet below 80x", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "poscover2-")), "positions.json");
    let bars: Candle[] = [bar(0, 100_000)];
    const book = new PositionBook(path, async () => bars);
    expect(await book.handle("btc 40x short", 1, T0)).toMatch(/at halfway and at 80%/);
    bars = [bar(1, 100_750, 100_750, 100_750)]; // 30% of the way to 102,500
    expect(await book.check(T0 + 2 * MIN)).toEqual([]);
  });
});

describe("re-arming the 20/50/80% warnings", () => {
  it("fires a warning again after price backs off 10 points below its level", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "posrearm-")), "positions.json");
    let bars: Candle[] = [bar(0, 100_000)];
    const book = new PositionBook(path, async () => bars);
    await book.handle("btc 10x long", 1, T0); // liq 90,000; 50% = 95,000, 80% = 92,000
    bars = [bar(1, 94_800, 94_800, 94_800)]; // 52%
    expect((await book.check(T0 + 2 * MIN)).map((m) => m.text).join()).toContain("52% of the way");
    bars = [bar(2, 95_500, 95_500, 95_500)]; // 45%: not 10 points back yet
    expect(await book.check(T0 + 3 * MIN)).toEqual([]);
    bars = [bar(3, 94_900, 94_900, 94_900)]; // 51% again: still armed off, no repeat
    expect(await book.check(T0 + 4 * MIN)).toEqual([]);
    bars = [bar(4, 96_100, 96_100, 96_100)]; // 39%: re-armed
    expect(await book.check(T0 + 5 * MIN)).toEqual([]);
    bars = [bar(5, 94_700, 94_700, 94_700)]; // 53%: warns again
    expect((await book.check(T0 + 6 * MIN)).map((m) => m.text).join()).toContain("53% of the way");
  });

  it("re-arms the 20% warning at 80x+ too", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "posrearm2-")), "positions.json");
    let bars: Candle[] = [bar(0, 100_000)];
    const book = new PositionBook(path, async () => bars);
    await book.handle("btc 100x long", 1, T0); // liq 99,000
    bars = [bar(1, 99_750, 99_750, 99_750)]; // 25%
    expect((await book.check(T0 + 2 * MIN))).toHaveLength(1);
    bars = [bar(2, 99_920, 99_920, 99_920)]; // 8%: re-armed
    expect(await book.check(T0 + 3 * MIN)).toEqual([]);
    bars = [bar(3, 99_760, 99_760, 99_760)]; // 24%: warns again
    expect((await book.check(T0 + 4 * MIN)).map((m) => m.text).join()).toContain("24% of the way");
  });
});

describe("survival gauge every 4 hours", () => {
  it("sends a gauge for 25x+ every 4h, logs it privately, and reports how past ones held up", async () => {
    const dir = mkdtempSync(join(tmpdir(), "posgauge-"));
    const path = join(dir, "positions.json");
    const gauges = join(dir, "position-gauges.jsonl");
    const start = Date.parse("2026-12-23T00:30:00Z");
    // Gentle 0.02% wiggles around 100,000.
    const wiggle = (t0: number, n: number) => Array.from({ length: n }, (_, i) => ({ openTime: t0 + i * MIN, open: 100_000, high: 100_000, low: 100_000, close: 100_000 * (1 + (i % 2 ? 0.0002 : -0.0002)), volume: 1, closeTime: t0 + (i + 1) * MIN - 1 }));
    let now = start;
    const book = new PositionBook(path, async (_s, limit) => wiggle(now - limit * MIN, limit), gauges, async (_s, end, limit) => wiggle(end - limit * 5 * MIN, limit));
    await book.handle("btc 40x short @ 100000", 1, start);
    now = start + 3 * 3_600_000;
    expect((await book.check(now)).filter((m) => m.text.includes("Survival gauge"))).toEqual([]); // not 4h yet
    now = start + 4 * 3_600_000 + MIN;
    const g = (await book.check(now)).find((m) => m.text.includes("Survival gauge"))!;
    expect(g.text).toMatch(/BTC SHORT 40x[\s\S]*% chance it isn't reached before 09:00 UTC \(London open at 08:00 UTC/);
    expect(readFileSync(gauges, "utf8").trim().split("\n")).toHaveLength(1);
    now += 30 * MIN;
    expect((await book.check(now)).filter((m) => m.text.includes("Survival gauge"))).toEqual([]); // next one in 4h
    expect(await book.handle("gauge", 9, now)).toContain("none has reached its end time yet");
    now = Date.parse("2026-12-23T10:00:00Z");
    expect(await book.handle("gauge", 10, now)).toMatch(/1 reading\(s\) resolved[\s\S]*actually survived 100%[\s\S]*Too few to judge/);
  });

  it("stays quiet below 25x", async () => {
    const dir = mkdtempSync(join(tmpdir(), "posgauge2-"));
    let bars: Candle[] = [bar(0, 100_000)];
    const book = new PositionBook(join(dir, "positions.json"), async () => bars, join(dir, "g.jsonl"), async () => bars);
    await book.handle("btc 10x long", 1, T0);
    bars = [bar(300, 100_000)];
    expect((await book.check(T0 + 5 * 3_600_000)).filter((m) => m.text.includes("Survival gauge"))).toEqual([]);
  });
});

describe("commands and silent mode", () => {
  it("lists the commands", async () => {
    const book = new PositionBook(null, async () => [bar(0, 100_000)]);
    for (const t of ["commands", "/help", "Help"]) expect(await book.handle(t, 1, T0)).toContain("📋 Commands");
  });

  it("silent mutes gauges and cover ideas but keeps warnings, and is remembered between jobs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "possilent-"));
    const path = join(dir, "positions.json");
    const gauges = join(dir, "position-gauges.jsonl");
    const start = Date.parse("2026-12-23T00:30:00Z");
    let now = start;
    let px = 100_000;
    const wiggle = (t0: number, n: number) => Array.from({ length: n }, (_, i) => ({ openTime: t0 + i * MIN, open: px, high: px, low: px, close: px * (1 + (i % 2 ? 0.0002 : -0.0002)), volume: 1, closeTime: t0 + (i + 1) * MIN - 1 }));
    const fetch = async (_s: string, limit: number) => wiggle(now - limit * MIN, limit);
    const book = new PositionBook(path, fetch, gauges, async (_s, end, limit) => wiggle(end - limit * 5 * MIN, limit));
    await book.handle("btc 100x short @ 100000", 1, start); // liq ~101,000
    expect(await book.handle("silent", 2, start)).toContain("🔕");
    expect(new PositionBook(path, fetch).isSilent).toBe(true);
    now = start + 4 * 3_600_000 + MIN;
    px = 100_300; // 30% of the way: the 20% warning still comes, without the cover idea
    const msgs = (await book.check(now)).map((m) => m.text);
    expect(msgs.some((t) => t.includes("of the way"))).toBe(true);
    expect(msgs.join()).not.toContain("Survival gauge");
    expect(msgs.join()).not.toContain("If you want cover");
    expect(readFileSync(gauges, "utf8").trim().split("\n")).toHaveLength(1); // still logged privately
    expect(await book.handle("loud", 3, now)).toContain("🔔");
    expect(new PositionBook(path, fetch).isSilent).toBe(false);
  });
});

describe("timed plays: leverage open or not, and how they won", () => {
  it("grades the path", () => {
    expect(pathGrade(true, 28, 30)).toBe("smooth win");
    expect(pathGrade(true, 10, 30)).toBe("bumpy win");
    expect(pathGrade(false, 20, 30)).toBe("gave it back");
    expect(pathGrade(false, 5, 30)).toBe("loss");
    expect(pathGrade(false, 0, 30)).toBe("never ahead");
  });

  it("flags leverage open, scores the path, logs privately, and splits the record (paper apart)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "posrec-"));
    const path = join(dir, "positions.json");
    let bars: Candle[] = [bar(0, 100_000)];
    const book = new PositionBook(path, async () => bars);
    await book.handle("btc 10x long @ 100000", 1, T0);
    expect(await book.handle("btc up 5m", 2, T0)).toContain("Leverage open: yes");
    expect(await book.handle("paper btc up 5m", 3, T0)).toContain("paper, not placed");
    // Ahead every minute, ends up: a smooth win.
    bars = [1, 2, 3, 4, 5, 6].map((i) => bar(i, 100_000 + i * 50));
    const msgs = (await book.check(T0 + 7 * MIN)).map((m) => m.text);
    expect(msgs.filter((t) => t.includes("Smooth win"))).toHaveLength(2);
    expect(msgs.some((t) => t.startsWith("✅ Paper"))).toBe(true);
    await book.handle("closed", 4, T0 + 8 * MIN);
    expect(await book.handle("btc up 5m", 5, T0 + 8 * MIN)).toContain("Leverage open: no");
    const rec = await book.handle("record", 6, T0 + 9 * MIN);
    expect(rec).toMatch(/Leverage open\s*: 1 of 1 won/);
    expect(rec).toMatch(/Paper \(not placed\): 1 of 1 won/);
    expect(rec).toContain("too few to compare");
    expect(rec).toMatch(/30 min or less\s*: 1 of 1 won/);
    expect(rec).toMatch(/2h or more\s*: none yet/);
    expect(readFileSync(join(dir, "position-results.jsonl"), "utf8").trim().split("\n")).toHaveLength(2);
  });
});

describe("target for a leverage position", () => {
  it("odds: nearer target comes first more often; losing-side target flagged", () => {
    const near = targetOdds({ side: "LONG", price: 100_000, liq: 97_500, target: 100_500, sigmaPerMin: 0.0005 });
    expect(near.profitSide).toBe(true);
    expect(near.targetFirst!).toBeCloseTo(Math.log(100_000 / 97_500) / (Math.log(100_000 / 97_500) + Math.log(100_500 / 100_000)), 6);
    expect(near.targetFirst!).toBeGreaterThan(0.8);
    expect(near.touchTarget).toBeGreaterThan(near.touchLiq);
    const wrong = targetOdds({ side: "LONG", price: 100_000, liq: 97_500, target: 99_000, sigmaPerMin: 0.0005 });
    expect([wrong.profitSide, wrong.targetFirst]).toEqual([false, null]);
  });

  it("sets a target, replies with odds, and pings once when it trades", async () => {
    const dir = mkdtempSync(join(tmpdir(), "postarget-"));
    let px = 100_000;
    let t = T0;
    const series = (limit: number) => Array.from({ length: limit }, (_, i) => ({ openTime: t - (limit - i) * MIN, open: px, high: px * 1.0003, low: px * 0.9997, close: px * (1 + (i % 2 ? 0.0002 : -0.0002)), volume: 1, closeTime: t - (limit - i - 1) * MIN - 1 }));
    const book = new PositionBook(join(dir, "positions.json"), async (_s, limit) => series(limit));
    expect(await book.handle("target 100500", 1, t)).toContain("No open leverage position");
    await book.handle("btc 40x long @ 100000", 2, t);
    const r = (await book.handle("target 100500", 3, t))!;
    expect(r).toMatch(/target first ~\d+%, liquidation first ~\d+%/);
    expect(r).toContain("untested");
    t += 2 * MIN;
    expect((await book.check(t)).map((m) => m.text).join()).not.toContain("🎯");
    px = 100_600;
    t += 2 * MIN;
    expect((await book.check(t)).map((m) => m.text).join()).toContain("🎯");
    t += 2 * MIN;
    expect((await book.check(t)).map((m) => m.text).join()).not.toContain("🎯");
    expect(await book.handle("target off", 4, t)).toContain("cleared");
  });
});

describe("liq: exchange's exact liquidation price", () => {
  it("replaces the rough level, is checked for side, and is cleared by a leverage change", async () => {
    const dir = mkdtempSync(join(tmpdir(), "posliq-"));
    const px = 100_000;
    const bars = async (_s: string, limit: number) => Array.from({ length: limit }, (_, i) => ({ openTime: T0 - (limit - i) * MIN, open: px, high: px, low: px, close: px, volume: 1, closeTime: T0 - (limit - i - 1) * MIN - 1 }));
    const path = join(dir, "positions.json");
    const book = new PositionBook(path, bars);
    const saved = () => (JSON.parse(readFileSync(path, "utf8")) as Position[])[0]!;
    expect(await book.handle("liq 98000", 1, T0)).toContain("No open leverage position");
    await book.handle("btc 40x long @ 100000", 2, T0);
    expect(await book.handle("liq 101000", 3, T0)).toContain("wrong side");
    const r = (await book.handle("liq 98000", 4, T0))!;
    expect(r).toContain("98,000");
    expect(r).toContain("97,500"); // the rough one
    expect(r).toContain("500 closer");
    expect(roughLiq(saved())).toBe(98_000);
    expect(await book.handle("target 100500", 5, T0)).toContain("liquidation (your exchange's) 98,000");
    await book.handle("reduced btc leverage to 20x", 6, T0);
    expect(saved().liq).toBeUndefined();
    await book.handle("liq 95500", 7, T0);
    expect(await book.handle("liq rough", 8, T0)).toContain("rough");
    expect(saved().liq).toBeUndefined();
  });
});
