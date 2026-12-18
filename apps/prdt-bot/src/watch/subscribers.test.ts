import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SubscriberStore, decrypt, encrypt, parseCommand, DELIVERY_KEEP_MS } from "./subscribers.js";
import type { FadeCall, FadeWatchConfig } from "./fadeWatch.js";

const tmp = () => join(mkdtempSync(join(tmpdir(), "subs-")), "subs.enc.json");
const OWNER = "42";
const SUB = "777";

describe("encryption", () => {
  it("round-trips, hides the content, and refuses the wrong key", () => {
    const sealed = encrypt('{"chatId":"777"}', "k1");
    expect(sealed).not.toContain("777");
    expect(decrypt(sealed, "k1")).toBe('{"chatId":"777"}');
    expect(() => decrypt(sealed, "k2")).toThrow();
  });
});

describe("SubscriberStore", () => {
  it("adds, stops and purges, and the file never holds a chat id in clear text", () => {
    const p = tmp();
    const s = new SubscriberStore(p, "key");
    expect(s.add(SUB, 1000)).toBe(true);
    expect(s.add(SUB, 2000)).toBe(false);
    s.recordDelivery({ key: "BTCUSDT@1", chatId: SUB, messageId: 5, ts: 1000 }, 1000);
    s.addOutcome(SUB, { ts: 1, symbol: "BTCUSDT", barClose: 1, outcome: "won", text: "won", sourceMessageId: 9 });
    expect(readFileSync(p, "utf8")).not.toContain(SUB);

    const again = new SubscriberStore(p, "key");
    expect(again.list()).toEqual([{ chatId: SUB, joinedAt: 1000, lastContactAt: 1000 }]);
    expect(again.deliveriesOf("BTCUSDT@1")).toHaveLength(1);
    expect(again.outcomesOf(SUB)).toEqual([{ ts: 1, symbol: "BTCUSDT", barClose: 1, outcome: "won", text: "won", sourceMessageId: 9 }]);

    // /stop keeps the record; follow-ups stop because they're no longer subscribed.
    expect(again.remove(SUB)).toBe(true);
    expect(again.deliveriesOf("BTCUSDT@1")).toEqual([]);
    expect(again.outcomesOf(SUB)).toHaveLength(1);

    expect(again.purge(SUB)).toEqual({ subscribed: false, deliveries: 1, outcomes: 1 });
    const after = new SubscriberStore(p, "key");
    expect(after.list()).toEqual([]);
    expect(after.outcomesOf(SUB)).toEqual([]);
    expect(after.messagesOf(SUB).size).toBe(0);
  });

  it("refuses to open with the wrong key rather than starting empty", () => {
    const p = tmp();
    new SubscriberStore(p, "key").add(SUB, 1);
    expect(() => new SubscriberStore(p, "other")).toThrow(/SUBSCRIBER_KEY/);
  });

  it("drops deliveries older than two weeks", () => {
    const s = new SubscriberStore(tmp(), "key");
    s.add(SUB, 0);
    s.recordDelivery({ key: "old", chatId: SUB, messageId: 1, ts: 0 }, 0);
    s.recordDelivery({ key: "new", chatId: SUB, messageId: 2, ts: DELIVERY_KEEP_MS + 1 }, DELIVERY_KEEP_MS + 1);
    expect([...s.messagesOf(SUB).values()]).toEqual(["new"]);
  });
});

describe("parseCommand", () => {
  it.each([
    ["/start", "start"], ["/start _tgr_5sJHKpUyODk5", "start"], ["/START", "start"], ["/start@TPeeper_bot", "start"],
    ["/stop", "stop"], ["/unsubscribe", "stop"], ["/purge", "purge"], ["/delete", "purge"], ["/purge confirm", "purge-confirm"],
    ["/purge_confirm", "purge-confirm"], ["/help", "help"], ["won", null], ["/whatever", null], ["start", null],
  ])("%s → %s", (text, want) => expect(parseCommand(text)).toBe(want));
});

const cfg = (dir: string): FadeWatchConfig => ({
  lead: "COREUSDT", targets: ["BTCUSDT"], interval: "5m", params: { windowBars: 6, holdBars: 6, leadMovePct: 0.015, ownMovePct: 0.0015, side: "dump" },
  maxLateSec: 120, wakeOffsetSec: 3, statePath: join(dir, "s.json"), journalPath: join(dir, "j.jsonl"),
  outcomesPath: join(dir, "o.jsonl"), reviewsPath: null, backtestBlowoutRate: {}, backtest: {}, breakeven: 0.526, autoMissAfterMin: 120, againstPct: 0,
  shadowRules: [], shadowJournalPath: null, confidence: { window: 50, minSettled: 50, upAt: 0.55, downBelow: 0.526 },
  sandwich: { enabled: false, dipPct: 0.002, withinMin: 15 }, sandwichesPath: null, confirm: null, nyOpenCaution: false,
});

const call: FadeCall = {
  ts: 1_000_000, symbol: "BTCUSDT", lead: "COREUSDT", bet: "UP", barClose: 999_999, lateSec: 4, signalClose: 100,
  alertPrice: 100, settleAt: 2_800_000, holdMin: 30, leadPct: -0.02, ownPct: -0.005, telegramMessageId: 10,
};

/** A fake Telegram: queue updates for getUpdates, record every sendMessage. */
function fakeTelegram(opts: { blocked?: Set<string> } = {}) {
  const sent: Record<string, unknown>[] = [];
  let queue: unknown[] = [];
  let nextId = 900;
  let updateId = 1;
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    const method = url.split("/").pop()!;
    const body = JSON.parse(init.body) as Record<string, unknown>;
    if (method === "getUpdates") {
      const result = queue;
      queue = [];
      return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    }
    if (opts.blocked?.has(String(body["chat_id"]))) {
      return new Response(JSON.stringify({ ok: false, description: "Forbidden: bot was blocked by the user" }), { status: 403 });
    }
    sent.push(body);
    return new Response(JSON.stringify({ ok: true, result: { message_id: nextId++ } }), { status: 200 });
  });
  const say = (chatId: string, text: string, replyTo?: number) =>
    queue.push({
      update_id: updateId++,
      message: { message_id: 100 + updateId, date: 1_700, text, chat: { id: chatId }, ...(replyTo === undefined ? {} : { reply_to_message: { message_id: replyTo } }) },
    });
  return { sent, say };
}

async function watcherWith(dir: string, store: SubscriberStore | null) {
  const { FadeWatcher } = await import("./fadeWatch.js");
  const { TelegramInbox } = await import("./fadeReplies.js");
  const { AlertDispatcher } = await import("../alerts.js");
  writeFileSync(join(dir, "j.jsonl"), JSON.stringify(call) + "\n");
  return new FadeWatcher(cfg(dir), new AlertDispatcher([]), undefined, new TelegramInbox("TOKEN", OWNER, { attempts: 1, baseDelayMs: 0, sleep: async () => {} }), null, store);
}

describe("FadeWatcher with direct-message subscribers", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("/start subscribes, alerts and follow-ups reach them, their replies stay out of your record, /purge wipes them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fadesubs-"));
    const store = new SubscriberStore(join(dir, "subs.enc.json"), "key");
    const tg = fakeTelegram();
    const w = await watcherWith(dir, store);
    const priv = w as unknown as {
      broadcastAlert(a: unknown, key: string, now: number): Promise<void>;
      followUpSubscribers(c: FadeCall, t: (chatId: string) => string): Promise<void>;
    };

    tg.say(SUB, "/start _tgr_abc");
    await w.checkReplies(0);
    expect(store.has(SUB)).toBe(true);
    expect(String(tg.sent.at(-1)!["text"])).toContain("subscribed");

    // A new alert goes to them, and a follow-up threads under their copy.
    await priv.broadcastAlert({ symbol: "BTCUSDT", timeframeMin: 30, direction: "UP", confidence: 0, entryPrice: 100, reason: "why", strategy: "fade-watch", live: false, ts: 1 }, "BTCUSDT@999999", 1_000_000);
    const alertMsg = tg.sent.at(-1)!;
    expect(alertMsg).toMatchObject({ chat_id: SUB });
    expect(String(alertMsg["text"])).toContain("BTC — bet UP");
    await priv.followUpSubscribers(call, () => "result: won");
    expect(tg.sent.at(-1)).toMatchObject({ chat_id: SUB, text: "result: won", reply_parameters: { message_id: 900 + 1 } });

    // Their "won" is logged to their record, not yours.
    tg.say(SUB, "won", 901);
    await w.checkReplies(0);
    expect(store.outcomesOf(SUB)).toEqual([expect.objectContaining({ symbol: "BTCUSDT", outcome: "won" })]);
    expect(() => readFileSync(join(dir, "o.jsonl"), "utf8")).toThrow(); // owner log untouched

    // /purge asks first; /purge confirm deletes everything.
    tg.say(SUB, "/purge");
    await w.checkReplies(0);
    expect(store.has(SUB)).toBe(true);
    tg.say(SUB, "/purge confirm");
    await w.checkReplies(0);
    expect(store.has(SUB)).toBe(false);
    expect(store.outcomesOf(SUB)).toEqual([]);
    expect(store.messagesOf(SUB).size).toBe(0);
    expect(String(tg.sent.at(-1)!["text"])).toContain("Deleted your subscription");
  });

  it("deletes the data of someone who blocked the bot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fadesubs-"));
    const store = new SubscriberStore(join(dir, "subs.enc.json"), "key");
    store.add(SUB, 1);
    fakeTelegram({ blocked: new Set([SUB]) });
    const w = await watcherWith(dir, store);
    await (w as unknown as { broadcastAlert(a: unknown, k: string, n: number): Promise<void> }).broadcastAlert(
      { symbol: "BTCUSDT", timeframeMin: 30, direction: "UP", confidence: 0, entryPrice: 1, reason: "x", strategy: "fade-watch", live: false, ts: 1 }, "k", 1
    );
    expect(store.has(SUB)).toBe(false);
  });

  it("the owner chat can't purge, and without a key nothing is stored", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fadesubs-"));
    const tg = fakeTelegram();
    const w = await watcherWith(dir, null);
    tg.say(OWNER, "/purge");
    tg.say(SUB, "/start");
    await w.checkReplies(0);
    expect(String(tg.sent[0]!["text"])).toContain("owner chat");
    expect(String(tg.sent[1]!["text"])).toContain("aren't switched on");
  });
});

describe("quiet-day tips", () => {
  afterEach(() => vi.unstubAllGlobals());
  const H = 3_600_000;

  it("one tip after 24h with no alert, in order, never to the owner, none after the last", async () => {
    const { TIPS } = await import("./subscribers.js");
    const dir = mkdtempSync(join(tmpdir(), "fadetips-"));
    const store = new SubscriberStore(join(dir, "subs.enc.json"), "key");
    store.add(SUB, 0);
    store.add(OWNER, 0); // even if the owner pressed Start somehow, they get no tips
    const tg = fakeTelegram();
    const w = await watcherWith(dir, store);

    expect(await w.sendQuietTips(23 * H)).toBe(0); // not quiet long enough
    expect(await w.sendQuietTips(24 * H)).toBe(1);
    expect(tg.sent.at(-1)).toMatchObject({ chat_id: SUB, text: TIPS[0] });
    expect(await w.sendQuietTips(30 * H)).toBe(0); // one per quiet stretch

    // An alert resets the clock.
    store.recordDelivery({ key: "k", chatId: SUB, messageId: 1, ts: 40 * H }, 40 * H);
    expect(await w.sendQuietTips(60 * H)).toBe(0);
    expect(await w.sendQuietTips(64 * H)).toBe(1);
    expect(tg.sent.at(-1)).toMatchObject({ text: TIPS[1] });

    // Run through the rest; after the last tip, nothing more.
    for (let i = 2, t = 88 * H; i < TIPS.length; i++, t += 24 * H) expect(await w.sendQuietTips(t)).toBe(1);
    expect(await w.sendQuietTips(10_000 * H)).toBe(0);
    expect(tg.sent.filter((m) => m["chat_id"] === OWNER)).toEqual([]);
  });
});

describe("subscriber texts", () => {
  it("welcome, purge and tips never mention CORE", async () => {
    const { WELCOME, PURGE_ASK, TIPS, purgeDone } = await import("./subscribers.js");
    for (const t of [WELCOME, PURGE_ASK, ...TIPS, purgeDone({ subscribed: true, deliveries: 1, outcomes: 1 })]) expect(t).not.toMatch(/core/i);
  });
});

describe("/streak", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("answers anyone, owner included, with the bot's streaks", async () => {
    expect(parseCommand("/streak")).toBe("streak");
    const dir = mkdtempSync(join(tmpdir(), "fadestreak-"));
    const tg = fakeTelegram();
    const w = await watcherWith(dir, new SubscriberStore(join(dir, "subs.enc.json"), "key"));
    tg.say(OWNER, "/streak");
    tg.say(SUB, "/streaks");
    await w.checkReplies(0);
    expect(tg.sent.map((m) => m["chat_id"])).toEqual([OWNER, SUB]);
    for (const m of tg.sent) expect(String(m["text"])).toContain("No settled calls yet");
  });
});
