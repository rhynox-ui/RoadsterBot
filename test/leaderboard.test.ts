import assert from "node:assert/strict";
import {test} from "node:test";
import {handleUpdate, type Deps} from "../src/bot";
import {lapTime, left} from "../src/leaderboard";
import {env, fakeClient, fakeTelegram, memoryD1, mockFetch} from "./helpers";

const T = 1_798_240_313;
const entries = Array.from({length: 13}, (_, i) => ({rank: i + 1, username: `driver${i + 1}`, totalPoints: 8129 - i, bestLapMs: i ? 94404 : null, laps: i ? 1 : 0, distanceKm: 15.2, lastPlayedAt: 1}));
const FREE = {entries, totals: {players: 13, points: 24824, distanceKm: 49}, updatedAt: 1};
const ev = (x: object) => ({id: 1, name: "Daily tournament", free: false, prize: null, live: true, opens: T + 60, starts: T + 7200, ends: T + 90000, results: T + 91200, phase: "registration", entry: "200000000000000000000", players: 1, minPlayers: 3, pot: "200000000000000000000", board: [], ...x});
const TOUR = {
  events: [ev({}), ev({id: 2, name: "Cup <b>", free: true, prize: "100 $ROADSTER", phase: "racing", ends: T + 3600, players: 5, board: [{rank: 1, username: "Driver2", points: 900}]}), ev({id: 3, name: "Hidden", phase: "cancelled"})],
  past: [{id: 9, name: "Weekly tournament", free: false, prize: null, ends: T - 9, winners: [{place: 1, wallet: "0xabc", username: "driver5", points: 700, prize: "1600000000000000000000"}]}],
};

function setup(routes: Record<string, unknown> = {"/api/leaderboard": FREE, "/api/tournament": TOUR}) {
  const db = memoryD1();
  const {tg, calls} = fakeTelegram({admins: []});
  const d: Deps = {env: env(db), db, tg, client: fakeClient({curves: [], tokens: {}}).client, now: T * 1000};
  const m = mockFetch(routes);
  const say = async (text: string, chat: object = {id: -1001, type: "supergroup"}) => {
    const n = calls.length;
    await handleUpdate(d, {message: {message_id: 9, chat, from: {id: 7}, text}});
    return calls.slice(n).filter((c) => c.method === "sendMessage").map((c) => c.body);
  };
  return {d, calls, say, ...m};
}
const data = (b: any) => b.reply_markup.inline_keyboard.flat().map((x: any) => x.callback_data).filter(Boolean);

test("times", () => {
  assert.equal(lapTime(94404), "1:34.40");
  assert.equal(lapTime(59999), "1:00.00");
  assert.equal(left(90000), "1d 1h");
  assert.equal(left(7200), "2h 0m");
  assert.equal(left(-5), "1m");
});

test("/Leaderboard (and the word) shows ten drivers with all details; pages and tabs open in place", async () => {
  const {d, calls, say, seen, restore} = setup();
  try {
    const [b] = await say("/Leaderboard");
    assert.match(b.text, /13 drivers · 24,824 points · 49 km/);
    assert.match(b.text, /🥇 <b>driver1<\/b> · 8,129 pts\n\s+15\.2 km · 0 laps\n/);
    assert.match(b.text, /🥈 <b>driver2<\/b> · 8,128 pts\n\s+15\.2 km · 1 lap · best lap 1:34\.40/);
    assert.match(b.text, /<b>10\.<\/b>/);
    assert.doesNotMatch(b.text, /driver11/);
    assert.deepEqual(data(b), ["lb:free:1", "lb:free:0", "lb:tour:0", "lb:free:0"]);
    assert.deepEqual(await say("/leaderboard"), [], "not twice within seconds");
    d.now! += 6000;
    assert.equal((await say("Leaderboard")).length, 1);
    assert.equal(seen.length, 1, "the website is asked once in 15 seconds");
    await handleUpdate(d, {callback_query: {id: "q", from: {id: 7}, data: "lb:free:1", message: {message_id: 55, chat: {id: -1001}}}});
    const edit = calls.filter((c) => c.method === "editMessageText").at(-1)!.body;
    assert.equal(edit.message_id, 55);
    assert.match(edit.text, /driver13/);
    assert.equal(data(edit)[0], "lb:free:0");
    assert.equal((await say("/leaderboard", {id: 7, type: "private"})).length, 1, "works in private too");
  } finally {
    restore();
  }
});

test("tournaments are their own board: phase, entry, pot, standings and last winners", async () => {
  const {say, restore} = setup();
  try {
    const [b] = await say("/leaderboard tournament");
    assert.match(b.text, /Daily tournament<\/b>\n🟢 Registration open · racing starts in 2h 0m\n1 joined \(needs 3\) · Entry 200 CORE · pot 200 CORE/);
    assert.match(b.text, /Cup &lt;b&gt;<\/b>\n🔴 Live · ends in 1h 0m\n5 joined · Free to enter · prize: 100 \$ROADSTER\n🥇 <b>Driver2<\/b> · 900 pts/);
    assert.match(b.text, /Last winners: Weekly tournament<\/b>\n🥇 <b>driver5<\/b> · 700 pts · 1,600 CORE/);
    assert.doesNotMatch(b.text, /Hidden|0xabc|24,824/);
  } finally {
    restore();
  }
});

test("one driver by name", async () => {
  const {say, restore} = setup();
  try {
    const [b] = await say("/leaderboard DRIVER2");
    assert.match(b.text, /<b>driver2<\/b>[\s\S]*Free mode: <b>#2<\/b> · 8,128 pts[\s\S]*Cup &lt;b&gt;: <b>#1<\/b> · 900 pts/);
    assert.match((await say("/leaderboard no<body"))[0].text, /<b>no&lt;body<\/b> isn't in the top 100 yet/);
  } finally {
    restore();
  }
});

test("if the website is down: the last saved board with its age, or a clear message", async () => {
  const a = setup();
  await a.say("/leaderboard");
  a.restore();
  const m = mockFetch({});
  try {
    a.d.now! += 5 * 60_000;
    assert.match((await a.say("/leaderboard"))[0].text, /from 5m ago[\s\S]*driver1/);
  } finally {
    m.restore();
  }
  const b = setup({});
  try {
    assert.match((await b.say("/leaderboard"))[0].text, /isn't answering right now/);
  } finally {
    b.restore();
  }
});
