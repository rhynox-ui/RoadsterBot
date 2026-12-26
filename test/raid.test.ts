import assert from "node:assert/strict";
import {test} from "node:test";
import {addWatch, handleUpdate, type Deps} from "../src/bot";
import {setMeta} from "../src/db";
import {activeRaid, bar, fetchCounts, findPost, parseOptions, parseRaid, pollRaids, raidText, watchSends, type Raid} from "../src/raid";
import {runScan} from "../src/scan";
import {env, fakeClient, fakeTelegram, curveLog, memoryD1} from "./helpers";

const GROUP = "-1001";
const ADMIN = 42;
const USER = 7;
const TWEET = "1869000000000000001";
const LINK = `https://x.com/Roadcoredao/status/${TWEET}`;
const ROADSTER = "0x9bef3427e345dede701f75d3255e8e329df7e7fe";
const CURVE = "0x8692374f762a228f14c9d8fe83cbfc25262ac0b1";
const WCORE = "0x40375c92d9faf44d2f9db9bd9ba41a3317a2404f";

/** Fake X mirror + memeko API. `counts` can change during a test; `delayMs` makes the mirror slow. */
function mockX(o: {counts?: {likes: number; retweets: number; replies: number; bookmarks: number}; down?: boolean; delayMs?: number} = {}) {
  const state = {counts: o.counts ?? {likes: 5, retweets: 2, replies: 1, bookmarks: 0}, down: !!o.down, calls: 0};
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const u = String(url);
    if (u.includes("fxtwitter") || u.includes("vxtwitter")) {
      state.calls++;
      if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
      if (state.down) return new Response("{}", {status: 503});
      if (u.includes("fxtwitter")) return new Response(JSON.stringify({code: 200, tweet: {id: TWEET, ...state.counts}}));
    }
    return new Response("{}", {status: 404});
  }) as typeof fetch;
  return {state, restore: () => (globalThis.fetch = orig)};
}

function setup(opts: {failSend?: boolean} = {}) {
  const db = memoryD1();
  const {tg, calls} = fakeTelegram({admins: [ADMIN], fail: (m) => (opts.failSend && m === "sendMessage" ? {ok: false, error_code: 400, description: "no"} : null)});
  const {client} = fakeClient({curves: [ROADSTER], head: 1000, tokens: {[ROADSTER]: {name: "Roadster", symbol: "ROADSTER", decimals: 18, supply: 10n ** 27n}, [WCORE]: {name: "W", symbol: "WCORE", decimals: 18, supply: 1n}}});
  return {d: {env: env(db), db, tg, client} as Deps, db, calls};
}
const group = (text: string, from = ADMIN) => ({message: {message_id: 5, chat: {id: Number(GROUP), type: "supergroup", title: "Roadster"}, from: {id: from}, text}});
const said = (calls: any[]) => calls.filter((c) => c.method === "sendMessage" && c.body.chat_id === GROUP);

test("finding X links and reading targets", () => {
  assert.deepEqual(findPost(`gm, raid this ${LINK}?s=20 now`), {tweetId: TWEET, url: LINK});
  assert.equal(findPost(`twitter.com/i/web/status/${TWEET}`)!.url, `https://x.com/i/web/status/${TWEET}`);
  assert.equal(findPost("https://x.com/Roadcoredao"), null, "profile links are not posts");
  const r = parseRaid([LINK, "50", "30", "20", "10", "45m", "lock"]);
  assert.ok(!("error" in r));
  assert.deepEqual([r.targets, r.minutes, r.lock], [{likes: 50, retweets: 30, replies: 20, bookmarks: 10}, 45, true]);
  const kv = parseOptions(["rt=40", "likes=100", "1h"]);
  assert.ok(!("error" in kv) && kv.targets.likes === 100 && kv.targets.retweets === 40 && kv.minutes === 60);
  assert.ok("error" in parseRaid(["50"]), "needs a link");
  assert.ok("error" in parseOptions(["0", "0", "0", "0"]), "needs a target");
  assert.ok("error" in parseOptions(["999m"]), "max time");
  assert.ok("error" in parseOptions(["banana"]));
  assert.equal(bar(5, 10), "▰▰▰▰▰▱▱▱▱▱");
  assert.equal(bar(50, 10), "▰▰▰▰▰▰▰▰▰▰");
});

test("X counts: fxtwitter, vxtwitter backup, null when both are down", async () => {
  const x = mockX({counts: {likes: 9, retweets: 3, replies: 2, bookmarks: 1}});
  try {
    assert.deepEqual(await fetchCounts(TWEET), {likes: 9, retweets: 3, replies: 2, bookmarks: 1});
    x.state.down = true;
    assert.equal(await fetchCounts(TWEET), null);
  } finally {
    x.restore();
  }
  const orig = globalThis.fetch;
  globalThis.fetch = (async (u: string) =>
    String(u).includes("vxtwitter") ? new Response(JSON.stringify({likes: 4, retweets: 1, replies: 0})) : new Response("", {status: 500})) as typeof fetch;
  try {
    assert.deepEqual(await fetchCounts(TWEET), {likes: 4, retweets: 1, replies: 0, bookmarks: 0});
  } finally {
    globalThis.fetch = orig;
  }
});

test("/raid with lock: card + buttons, live updates, done → unlock and thanks", async () => {
  const x = mockX();
  try {
    const {d, db, calls} = setup();
    const t0 = 1_000_000;
    d.now = t0;
    await handleUpdate(d, group(`/raid ${LINK} 10 5 3 30m lock`));
    const card = said(calls).at(-1)!;
    assert.match(card.body.text, /RAID IN PROGRESS[\s\S]*Likes<\/b> 5 \/ 10[\s\S]*Chat locked/);
    const kb = card.body.reply_markup.inline_keyboard.flat();
    assert.ok(kb.some((b: any) => b.url === `https://x.com/intent/like?tweet_id=${TWEET}`));
    assert.ok(kb.some((b: any) => b.url === `https://x.com/intent/retweet?tweet_id=${TWEET}`));
    const lock = calls.find((c) => c.method === "setChatPermissions")!;
    assert.equal(lock.body.permissions.can_send_messages, false);
    const r = (await activeRaid(db, GROUP))!;
    assert.equal(r.lock, 1);

    // A second raid can't start while one runs.
    await handleUpdate(d, group(`/raid ${LINK} 10`));
    assert.match(said(calls).at(-1)!.body.text, /already running/);

    // Progress: edited (not re-sent).
    x.state.counts = {likes: 8, retweets: 4, replies: 1, bookmarks: 0};
    await pollRaids(db, d.tg, t0 + 40_000);
    const edit = calls.filter((c) => c.method === "editMessageText").at(-1)!;
    assert.match(edit.body.text, /Likes<\/b> 8 \/ 10/);

    // Targets hit → complete, unlocked, thank-you.
    x.state.counts = {likes: 12, retweets: 6, replies: 3, bookmarks: 0};
    await pollRaids(db, d.tg, t0 + 120_000);
    assert.equal(await activeRaid(db, GROUP), null);
    const unlock = calls.filter((c) => c.method === "setChatPermissions").at(-1)!;
    assert.equal(unlock.body.permissions.can_send_messages, true);
    assert.match(said(calls).at(-1)!.body.text, /Raid complete![\s\S]*2 min[\s\S]*unlocked/);
    assert.match(calls.filter((c) => c.method === "editMessageText").at(-1)!.body.text, /RAID COMPLETE/);
  } finally {
    x.restore();
  }
});

test("raid card edits are spaced out (buy alerts keep Telegram's limit)", async () => {
  const x = mockX();
  try {
    const {d, db, calls} = setup();
    d.now = 0;
    await handleUpdate(d, group(`/raid ${LINK} 1000 30m`));
    let n = 0;
    for (let t = 15_000; t <= 120_000; t += 15_000) {
      x.state.counts = {...x.state.counts, likes: x.state.counts.likes + 1};
      await pollRaids(db, d.tg, t);
      n = calls.filter((c) => c.method === "editMessageText").length;
    }
    assert.ok(n <= 4, `at most one edit per 30 s, got ${n} in 2 min`);
  } finally {
    x.restore();
  }
});

test("time runs out → ended and unlocked; /endraid stops it; mirror down keeps it running", async () => {
  const x = mockX({counts: {likes: 0, retweets: 0, replies: 0, bookmarks: 0}});
  try {
    const {d, db, calls} = setup();
    d.now = 0;
    await handleUpdate(d, group(`/raid ${LINK} 100 5m lock`));
    x.state.down = true;
    await pollRaids(db, d.tg, 60_000);
    assert.ok(await activeRaid(db, GROUP), "still running while X counts can't be read");
    await pollRaids(db, d.tg, 5 * 60_000 + 1);
    assert.equal(await activeRaid(db, GROUP), null);
    assert.match(said(calls).at(-1)!.body.text, /time is up[\s\S]*unlocked/);
    assert.equal(calls.filter((c) => c.method === "setChatPermissions").at(-1)!.body.permissions.can_send_messages, true);

    x.state.down = false;
    await handleUpdate(d, group(`/raid ${LINK} 100 30m`));
    await handleUpdate(d, group("/endraid"));
    assert.equal(await activeRaid(db, GROUP), null);
    await handleUpdate(d, group("/endraid"));
    assert.match(said(calls).at(-1)!.body.text, /No raid is running/);
  } finally {
    x.restore();
  }
});

test("lock without rights: raid still runs, with a note", async () => {
  const x = mockX();
  try {
    const db = memoryD1();
    const {tg, calls} = fakeTelegram({admins: [ADMIN], fail: (m) => (m === "setChatPermissions" ? {ok: false, error_code: 400, description: "not enough rights"} : null)});
    const d = {env: env(db), db, tg, client: fakeClient({curves: [ROADSTER], }).client} as Deps;
    await handleUpdate(d, group(`/raid ${LINK} 10 30m lock`));
    assert.match(said(calls).at(-1)!.body.text, /couldn.t lock the chat/);
    assert.equal((await activeRaid(db, GROUP))!.lock, 0);
  } finally {
    x.restore();
  }
});

test("any X link → offer with the post's numbers; only admins can start; once per post", async () => {
  const x = mockX({counts: {likes: 12, retweets: 3, replies: 4, bookmarks: 0}});
  try {
    const {d, db, calls} = setup();
    d.now = 0;
    await handleUpdate(d, group(`check this ${LINK}`, USER));
    const offer = said(calls).at(-1)!;
    assert.match(offer.body.text, /Raid this post\?[\s\S]*Now: ❤️ 12 · 🔁 3 · 💬 4[\s\S]*Targets: ❤️ 20 · 🔁 10 · 💬 10/);
    assert.equal(offer.body.reply_to_message_id, 5);
    const n = said(calls).length;
    await handleUpdate(d, group(`again ${LINK}`, USER));
    assert.equal(said(calls).length, n, "no second offer for the same post within 10 min");

    const cbq = (from: number, data: string) => ({callback_query: {id: "q", from: {id: from}, data, message: {message_id: 77, chat: {id: Number(GROUP)}, reply_to_message: {message_id: 5, text: `check this ${LINK}`}}}});
    await handleUpdate(d, cbq(USER, `r:l:${TWEET}`));
    assert.equal(await activeRaid(db, GROUP), null);
    assert.match(calls.filter((c) => c.method === "answerCallbackQuery").at(-1)!.body.text, /Only admins/);

    await handleUpdate(d, cbq(ADMIN, `r:l:${TWEET}`));
    const r = (await activeRaid(db, GROUP))!;
    assert.equal(r.tweet_url, LINK);
    assert.equal(r.lock, 1);
    assert.ok(calls.some((c) => c.method === "deleteMessage" && c.body.message_id === 77), "offer removed");
    assert.ok(calls.some((c) => c.method === "deleteMessage" && c.body.message_id === 5), "the message with the link goes too");

    // No offers while a raid runs.
    const n2 = said(calls).length;
    await handleUpdate(d, group(`x.com/someone/status/1869000000000000099`, USER));
    assert.equal(said(calls).length, n2);
  } finally {
    x.restore();
  }
});

test("/raidset and /autoraid; double targets button", async () => {
  const x = mockX();
  try {
    const {d, db, calls} = setup();
    await handleUpdate(d, group("/raidset 50 30 20 10 45m"));
    assert.match(said(calls).at(-1)!.body.text, /❤️ 50 · 🔁 30 · 💬 20 · 🔖 10 · ⏱ 45m/);
    await handleUpdate(d, group("/raidset 50", USER));
    assert.match(said(calls).at(-1)!.body.text, /Only admins/);
    await handleUpdate(d, {callback_query: {id: "q", from: {id: ADMIN}, data: `r:d:${TWEET}`, message: {message_id: 9, chat: {id: Number(GROUP)}}}});
    const r = (await activeRaid(db, GROUP))!;
    assert.deepEqual([r.t_likes, r.t_retweets, r.t_replies, r.t_bookmarks], [100, 60, 40, 20]);
    assert.equal(r.ends_at - r.started_at, 45 * 60_000);
    await handleUpdate(d, group("/endraid"));
    await handleUpdate(d, group("/autoraid off"));
    const n = said(calls).length;
    await handleUpdate(d, group(`look ${LINK}`, USER));
    assert.equal(said(calls).length, n, "no offer when autoraid is off");
  } finally {
    x.restore();
  }
});

test("a slow X mirror never delays buy alerts", async () => {
  const x = mockX({delayMs: 1500});
  try {
    const db = memoryD1();
    const sentAt: number[] = [];
    const {tg, calls} = fakeTelegram({admins: [ADMIN]});
    const buy = curveLog({token: ROADSTER, who: "0x3333333333333333333333333333333333333333", core: 100n, block: 995, curve: CURVE});
    const {client} = fakeClient({curves: [ROADSTER], head: 1000, logs: [buy], tokens: {[ROADSTER]: {name: "Roadster", symbol: "ROADSTER", decimals: 18, supply: 10n ** 27n}, [WCORE]: {name: "W", symbol: "WCORE", decimals: 18, supply: 1n}}});
    const d = {env: env(db), db, tg, client} as Deps;
    await addWatch(d, GROUP, ROADSTER);
    d.now = Date.now();
    await handleUpdate(d, group(`/raid ${LINK} 1000 30m lock`));
    await setMeta(db, "cursor", "990");
    const start = Date.now();
    const orig = tg.sendAlert.bind(tg);
    tg.sendAlert = (async (...a: Parameters<typeof orig>) => {
      sentAt.push(Date.now() - start);
      return orig(...a);
    }) as typeof tg.sendAlert;
    await runScan({env: env(db), db, tg, client}, 2500, 200);
    assert.equal(sentAt.length, 1, "the buy was posted during a locked raid");
    assert.ok(sentAt[0] < 1000, `buy posted after ${sentAt[0]} ms, before the slow raid check finished`);
    assert.ok(x.state.calls >= 1, "raid was still checked");
    assert.ok(calls.length > 0);
  } finally {
    x.restore();
  }
});

test("raid text when finished early or ended", () => {
  const r = {id: 1, chat_id: GROUP, tweet_id: TWEET, tweet_url: LINK, t_likes: 10, t_retweets: 0, t_replies: 0, t_bookmarks: 0, likes: 10, retweets: 0, replies: 0, bookmarks: 0, message_id: 1, lock: 0, saved_perms: null, started_at: 0, ends_at: 60_000, status: "ended", updated_at: 1} as Raid;
  assert.match(raidText(r), /RAID CANCELLED/);
  assert.doesNotMatch(raidText(r), /Reposts/, "targets of 0 are hidden");
});

test("raids by reply: /raid asks for the link, replying with it starts the raid (works without admin)", async () => {
  const x = mockX();
  try {
    const {d, db, calls} = setup();
    d.now = 1_000_000;
    await handleUpdate(d, group("/raid@RoadsterBuyBot"));
    const ask = said(calls).at(-1)!;
    assert.match(ask.body.text, /Reply to this message with the X post link/);
    assert.equal(ask.body.reply_markup.force_reply, true);
    const askId = (await db.prepare("SELECT key FROM meta WHERE key LIKE 'raidask:%'").first<{key: string}>())!.key.split(":").pop();
    const reply = (text: string, from = ADMIN) => ({
      message: {message_id: 6, chat: {id: Number(GROUP), type: "supergroup", title: "Roadster"}, from: {id: from}, text, reply_to_message: {message_id: Number(askId), from: {id: 1, is_bot: true, username: "RoadsterBuyBot"}, text: ask.body.text}},
    });
    await handleUpdate(d, reply("hello"));
    assert.match(said(calls).at(-1)!.body.text, /not an X post link/);
    await handleUpdate(d, reply(`${LINK}?s=19`, USER));
    assert.match(said(calls).at(-1)!.body.text, /Only admins/);
    assert.equal(await activeRaid(db, GROUP), null);
    await handleUpdate(d, reply(`${LINK}?a=x&s=19 40 20 30m`));
    const r = (await activeRaid(db, GROUP))!;
    assert.equal(r.tweet_id ?? (r as any).tweetId, TWEET);
    assert.match(said(calls).at(-1)!.body.text, /RAID IN PROGRESS[\s\S]*Likes<\/b> 5 \/ 40/);
  } finally {
    x.restore();
  }
});

test("/raid sent as a reply to a message with an X link uses that link", async () => {
  const x = mockX();
  try {
    const {d, db, calls} = setup();
    d.now = 1_000_000;
    await handleUpdate(d, {message: {message_id: 7, chat: {id: Number(GROUP), type: "supergroup", title: "Roadster"}, from: {id: ADMIN}, text: "/raid 30 20m", reply_to_message: {message_id: 3, from: {id: USER}, text: `look ${LINK}?s=19`}}});
    assert.ok(await activeRaid(db, GROUP));
    assert.match(said(calls).at(-1)!.body.text, /Likes<\/b> 5 \/ 30/);
  } finally {
    x.restore();
  }
});

test("added to a group: one hello that says admin is needed for raid offers", async () => {
  const {d, calls} = setup();
  const upd = (oldS: string, newS: string) => ({my_chat_member: {chat: {id: Number(GROUP), type: "supergroup", title: "Roadster"}, old_chat_member: {status: oldS}, new_chat_member: {status: newS}}});
  await handleUpdate(d, upd("left", "member"));
  assert.match(said(calls).at(-1)!.body.text, /Make me admin[\s\S]*\/protect[\s\S]*raid/);
  await handleUpdate(d, upd("member", "administrator"));
  assert.equal(said(calls).length, 1);
});

test("quick replies and raids live together: a saved reply answers, an X post link gets the offer, members can't raid", async () => {
  const x = mockX();
  try {
    const {d, db, calls} = setup();
    d.now = 1_000_000;
    await handleUpdate(d, group("/filter X https://x.com/Roadcoredao"));
    await handleUpdate(d, group("X", USER));
    assert.equal(said(calls).at(-1)!.body.text, "https://x.com/Roadcoredao");
    await handleUpdate(d, group(LINK, USER));
    assert.match(said(calls).at(-1)!.body.text, /Raid this post/);
    await handleUpdate(d, group(`/raid ${LINK} 10`, USER));
    assert.match(said(calls).at(-1)!.body.text, /Only admins/);
    assert.equal(await activeRaid(db, GROUP), null);
    await handleUpdate(d, group("/filter raid hi"));
    assert.match(said(calls).at(-1)!.body.text, /already one of my commands/);
  } finally {
    x.restore();
  }
});

const tap = (data: string, from = ADMIN, id = 77) => ({callback_query: {id: "q", from: {id: from}, data, message: {message_id: id, chat: {id: Number(GROUP)}}}});
const gone = (calls: any[]) => calls.filter((c) => c.method === "deleteMessage").map((c) => c.body.message_id).sort((a, b) => a - b);

test("an admin picks 20 min, 30 min or 1 hour; the link stays until the raid starts, then goes", async () => {
  const x = mockX();
  try {
    for (const [mins, how] of [[20, "s"], [60, "l"], [60, "d"]] as const) {
      const {d, db, calls} = setup();
      d.now = 1_000_000;
      await handleUpdate(d, group(LINK, USER));
      const kb = said(calls).at(-1)!.body.reply_markup.inline_keyboard;
      assert.deepEqual(kb[0].map((b: any) => b.text), ["⏱ 20 min", "✅ 30 min", "⏱ 1 hour"]);
      await handleUpdate(d, tap(`r:t:${TWEET}:${mins}`, USER));
      assert.equal(calls.filter((c) => c.method === "editMessageReplyMarkup").length, 0, "members can't change it");
      await handleUpdate(d, tap(`r:t:${TWEET}:${mins}`));
      const now = calls.find((c) => c.method === "editMessageReplyMarkup")!.body.reply_markup.inline_keyboard;
      assert.deepEqual(now[0].filter((b: any) => b.text.startsWith("✅")).map((b: any) => b.callback_data), [`r:t:${TWEET}:${mins}`]);
      assert.deepEqual(gone(calls), []);
      const start = now.flat().find((b: any) => b.callback_data === `r:${how}:${TWEET}:${mins}`);
      assert.ok(start && start.callback_data.length <= 64);
      await handleUpdate(d, tap(start.callback_data));
      const r = (await activeRaid(db, GROUP))!;
      assert.deepEqual([r.ends_at - r.started_at, r.lock, r.t_likes, r.tweet_url], [mins * 60_000, how === "l" ? 1 : 0, how === "d" ? 40 : 20, LINK]);
      assert.deepEqual(gone(calls), [5, 77]);
    }
  } finally {
    x.restore();
  }
});

test("/raid without a time asks how long and keeps its targets; with a time it starts at once; both remove the link", async () => {
  const x = mockX();
  try {
    const {d, db, calls} = setup();
    d.now = 1_000_000;
    await handleUpdate(d, group(`/raid ${LINK} 77 lock`));
    assert.equal(await activeRaid(db, GROUP), null);
    assert.match(said(calls).at(-1)!.body.text, /Raid this post[\s\S]*❤️ 77/);
    await handleUpdate(d, tap(`r:s:${TWEET}:60`));
    const r = (await activeRaid(db, GROUP))!;
    assert.deepEqual([r.t_likes, r.lock, r.ends_at - r.started_at], [77, 1, 3600_000]);
    assert.deepEqual(gone(calls), [5, 77]);
    const b = setup();
    b.d.now = 1_000_000;
    await handleUpdate(b.d, {message: {message_id: 8, chat: {id: Number(GROUP), type: "supergroup", title: "Roadster"}, from: {id: ADMIN}, text: "/raid 20m", reply_to_message: {message_id: 3, from: {id: USER}, text: LINK}}});
    assert.equal((await activeRaid(b.db, GROUP))!.ends_at, 1_000_000 + 20 * 60_000);
    assert.deepEqual(gone(b.calls), [3, 8], "the link and the command");
    const c = setup({failSend: true});
    await handleUpdate(c.d, group(`/raid ${LINK} 20m`));
    assert.deepEqual(gone(c.calls), [], "the link stays when the raid couldn't be posted");
  } finally {
    x.restore();
  }
});

test("Cancel raid: admins only, unlocks the chat, and an old button can't cancel a newer raid", async () => {
  const x = mockX();
  try {
    const {d, db, calls} = setup();
    d.now = 1_000_000;
    await handleUpdate(d, group(`/raid ${LINK} 100 1h lock`));
    const btn = said(calls).at(-1)!.body.reply_markup.inline_keyboard.flat().find((b: any) => /Cancel raid/.test(b.text));
    const said1 = () => calls.filter((c) => c.method === "answerCallbackQuery").at(-1)!.body.text;
    await handleUpdate(d, tap(btn.callback_data, USER));
    assert.match(said1(), /Only admins/);
    assert.ok(await activeRaid(db, GROUP));
    await handleUpdate(d, tap(btn.callback_data));
    assert.equal(await activeRaid(db, GROUP), null);
    assert.equal(calls.filter((c) => c.method === "setChatPermissions").at(-1)!.body.permissions.can_send_messages, true);
    const card = calls.filter((c) => c.method === "editMessageText").at(-1)!.body;
    assert.match(card.text, /RAID CANCELLED/);
    assert.ok(!JSON.stringify(card.reply_markup).includes("Cancel"));
    await handleUpdate(d, group(`/raid ${LINK} 100 30m`));
    await handleUpdate(d, tap(btn.callback_data));
    assert.match(said1(), /already over/);
    assert.ok(await activeRaid(db, GROUP));
    await handleUpdate(d, group("/cancelraid"));
    assert.equal(await activeRaid(db, GROUP), null);
  } finally {
    x.restore();
  }
});

test("a running raid stays at the bottom: moved below new messages, not in a quiet chat, at most every 30 s", async () => {
  const x = mockX();
  try {
    const {d, db, calls} = setup();
    watchSends(db, d.tg);
    const cards = () => said(calls).filter((c) => /RAID IN PROGRESS/.test(c.body.text));
    const msg = (id: number, now: number) => { d.now = now; return handleUpdate(d, {message: {message_id: id, chat: {id: Number(GROUP), type: "supergroup", title: "Roadster"}, from: {id: USER}, text: "gm"}}); };
    d.now = 0;
    await handleUpdate(d, group(`/raid ${LINK} 1000 1h`));
    const first = (await activeRaid(db, GROUP))!.message_id!;
    assert.equal(cards()[0].body.disable_notification, undefined, "the start is announced");
    await pollRaids(db, d.tg, 45_000);
    assert.equal(cards().length, 1, "nothing below: it stays");
    for (let i = 1; i <= 5; i++) await msg(first + 500 + i, 46_000);
    await pollRaids(db, d.tg, 60_000);
    assert.equal(cards().length, 2);
    assert.equal(cards()[1].body.disable_notification, true);
    assert.ok(JSON.stringify(cards()[1].body.reply_markup).includes("Cancel raid"));
    assert.ok(gone(calls).includes(first), "the old card is removed");
    // Fake ids are small, so give the moved card the id Telegram would.
    await db.prepare("UPDATE raids SET message_id = 5000").run();
    await pollRaids(db, d.tg, 100_000);
    assert.equal(cards().length, 2, "quiet again");
    await msg(5001, 101_000);
    await pollRaids(db, d.tg, 102_000);
    assert.equal(cards().length, 3);
    await db.prepare("UPDATE raids SET message_id = 6000").run();
    await msg(6001, 103_000);
    await pollRaids(db, d.tg, 117_000);
    assert.equal(cards().length, 3, "not again within 30 s");
    await pollRaids(db, d.tg, 133_000);
    assert.equal(cards().length, 4);
    // The bot's own buy alerts count too.
    const now = (await activeRaid(db, GROUP))!.message_id!;
    await d.tg.sendAlert(GROUP, "buy", undefined);
    assert.ok(Number((await db.prepare("SELECT value FROM meta WHERE key LIKE 'raid_below:%'").first<{value: string}>())!.value) > now);
    // The end is written on the newest card, and nothing moves afterwards.
    await handleUpdate(d, group("/endraid"));
    assert.equal(calls.filter((c) => c.method === "editMessageText").at(-1)!.body.message_id, now);
    await msg(9001, 200_000);
    await pollRaids(db, d.tg, 300_000);
    assert.equal(cards().length, 4);
    assert.equal(await db.prepare("SELECT 1 AS n FROM meta WHERE key LIKE 'raid_below:%'").first(), null);
  } finally {
    x.restore();
  }
});

test("moving the card: cancelled at that moment leaves no live card; when posting fails the old card stays", async () => {
  const x = mockX();
  try {
    for (const how of ["cancel", "fail"]) {
      const db = memoryD1();
      let armed = false;
      const {tg, calls} = fakeTelegram({admins: [ADMIN], fail: (m) => (armed && how === "fail" && m === "sendMessage" ? {ok: false, error_code: 400, description: "no"} : null)});
      const d = {env: env(db), db, tg, client: fakeClient({curves: [ROADSTER]}).client, now: 0} as Deps;
      await handleUpdate(d, group(`/raid ${LINK} 1000 1h`));
      const card = (await activeRaid(db, GROUP))!.message_id!;
      await handleUpdate(d, {message: {message_id: 900, chat: {id: Number(GROUP), type: "supergroup"}, from: {id: USER}, text: "gm"}});
      armed = true;
      if (how === "cancel") tg.onSent = async () => void (await db.prepare("UPDATE raids SET status = 'ended'").run());
      await pollRaids(db, tg, 40_000);
      const posted = 100 + calls.findIndex((c) => c.body.disable_notification) + 1;
      const removed = gone(calls).filter((i) => i > 100);
      if (how === "cancel") assert.deepEqual(removed, [posted], "the new card goes");
      else assert.deepEqual([removed, (await activeRaid(db, GROUP))!.message_id], [[], card]);
    }
  } finally {
    x.restore();
  }
});
