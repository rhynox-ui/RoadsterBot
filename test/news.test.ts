import assert from "node:assert/strict";
import {test} from "node:test";
import {handleUpdate, type Deps} from "../src/bot";
import {newsCron, newsPosts} from "../src/news";
import {env, fakeClient, fakeTelegram, memoryD1, mockFetch} from "./helpers";

const NOW = 1_798_240_313_000, T = NOW / 1000, HOME = "-100777";
const rec = (x: object = {}) => ({code: "abcd1234", city: "Dubai", track: "dubai", cars: "any", timeMs: 161_400, at: NOW - 60_000, name: "Nova", before: "Zed <b>", ...x});
const ev = (x: object = {}) => ({id: 1, name: "Daily tournament", city: "Dubai", free: false, prize: null, live: true, opens: T - 9, starts: T + 3500, ends: T + 90_000, results: T + 91_200, phase: "registration", entry: "200000000000000000000", players: 2, minPlayers: 3, pot: "0", board: [], ...x});
const past = (x: object = {}) => ({id: 9, name: "Weekly tournament", free: false, prize: null, ends: T - 1300, winners: [{place: 1, username: "driver5", points: 700, prize: "1600000000000000000000"}], ...x});
const OLD_WEEK = {id: 5, ended: NOW - 3 * 86_400_000, top: [{name: "Nova", points: 60}]};

function setup(o: {records?: object[]; week?: object; events?: object[]; past?: object[]; admins?: number[]; fail?: any} = {}) {
  const db = memoryD1();
  const {tg, calls} = fakeTelegram({admins: o.admins ?? [], fail: (m, b) => (m === "getChat" && b.chat_id === "@Roadstarcore" ? {ok: true, result: {id: Number(HOME)}} : o.fail?.(m, b))});
  const m = mockFetch({"/api/news": {records: o.records ?? [], week: o.week ?? OLD_WEEK}, "/api/tournament": {events: o.events ?? [], past: o.past ?? []}});
  const d: Deps = {env: env(db), db, tg, client: fakeClient({}).client, now: NOW};
  return {db, tg, d, run: (at = NOW) => newsCron({db, tg}, at), posts: () => calls.filter((c) => c.method === "sendMessage").map((c) => c.body), ...m};
}

test("a taken record is posted once in the project's group, with a button to race that time", async () => {
  const s = setup({records: [rec()]});
  try {
    await s.run(); await s.run(NOW + 60_000);
    assert.equal(s.posts().length, 1);
    const [p] = s.posts();
    assert.equal(p.chat_id, HOME);
    assert.match(p.text, /<b>Nova<\/b> took the Dubai record from <b>Zed &lt;b&gt;<\/b>: <b>2:41\.40<\/b>/);
    assert.equal(p.reply_markup.inline_keyboard[0][0].url, "https://roadsterx.site/race/?beat=abcd1234");
  } finally { s.restore(); }
});

test("what is posted: fresh, latest per city, tournaments with players, results of today, the week that just ended", () => {
  const keys = (n: any, t: any = null) => newsPosts(n, t, NOW).map((p) => p.key);
  assert.deepEqual(keys({records: [rec(), rec({code: "old", at: NOW - 120_000}), rec({code: "c", track: "bay"}), rec({code: "d", track: "sf", at: NOW - 3 * 3_600_000})], week: OLD_WEEK}), ["news:record:abcd1234", "news:record:c"]);
  assert.deepEqual(keys(null, {events: [ev(), ev({id: 2, players: 0}), ev({id: 3, starts: T + 7200}), ev({id: 4, phase: "racing", starts: T - 5}), ev({id: 5, live: false})], past: [past(), past({id: 8, ends: T - 90_000}), past({id: 7, winners: []})]}), ["news:start:1", "news:win:9"]);
  assert.deepEqual(keys({records: [], week: {...OLD_WEEK, ended: NOW - 1000}}), ["news:week:5"]);
  assert.deepEqual(keys({records: [], week: {id: 5, ended: NOW, top: []}}), []);
  const [start, win] = newsPosts(null, {events: [ev() as any], past: [past() as any]}, NOW);
  assert.match(start.text, /starts in 59m in Dubai!\n2 joined · needs 1 more to run · entry 200 CORE/);
  assert.equal(start.button.url, "https://roadsterx.site/tools/#/tournament");
  assert.match(win.text, /🥇 <b>driver5<\/b> · 1,600 CORE/);
  assert.match(newsPosts(null, {events: [ev({free: true, prize: "100 $ROADSTER"}) as any], past: []}, NOW)[0].text, /free to enter · prize: 100 \$ROADSTER/);
});

test("one post a minute, at most 5 a day and 3 records", async () => {
  const records = ["a", "b", "c", "d", "e"].map((x) => rec({code: x, track: x}));
  const s = setup({records, events: [1, 2, 3].map((id) => ev({id}))});
  try {
    await s.run();
    assert.equal(s.posts().length, 1);
    for (let i = 1; i < 12; i++) await s.run(NOW + i * 60_000);
    assert.equal(s.posts().length, 5);
  } finally { s.restore(); }
  const r = setup({records});
  try {
    for (let i = 0; i < 8; i++) await r.run(NOW + i * 60_000);
    assert.equal(r.posts().length, 3);
  } finally { r.restore(); }
});

test("nothing during a raid; it comes after", async () => {
  const s = setup({records: [rec()]});
  try {
    const cols = (await s.db.prepare("SELECT name, type FROM pragma_table_info('raids') WHERE (\"notnull\" = 1 AND dflt_value IS NULL AND pk = 0) OR name = 'status'").all<{name: string; type: string}>()).results;
    const v = cols.map((c) => (c.name === "chat_id" ? HOME : c.name === "status" ? "active" : /INT/.test(c.type) ? 1 : "x"));
    await s.db.prepare(`INSERT INTO raids (${cols.map((c) => c.name)}) VALUES (${cols.map(() => "?")})`).bind(...v).run();
    await s.run();
    assert.equal(s.posts().length, 0);
    await s.db.prepare("UPDATE raids SET status = 'done'").run();
    await s.run(NOW + 60_000);
    assert.equal(s.posts().length, 1);
  } finally { s.restore(); }
});

test("/gamenews: admins only; other groups get nothing until they turn it on; off works in the project's group too", async () => {
  const s = setup({records: [rec()], admins: [7]});
  const say = async (text: string, chat: number, from: number) => {
    const n = s.posts().length;
    await handleUpdate(s.d, {message: {message_id: 9, chat: {id: chat, type: "supergroup"}, from: {id: from}, text}});
    return s.posts().slice(n).map((p) => p.text).join();
  };
  try {
    assert.match(await say("/gamenews on", -1005, 8), /Only admins/);
    assert.match(await say("/gamenews", -1005, 7), /is <b>off<\/b> here/);
    assert.match(await say("/gamenews on", -1005, 7), /✅/);
    assert.match(await say("/gamenews off", Number(HOME), 7), /off here/);
    const n = s.posts().length;
    await s.run();
    assert.deepEqual(s.posts().slice(n).map((p) => p.chat_id), ["-1005"]);
  } finally { s.restore(); }
});

test("a refused post isn't tried every minute, a busy Telegram is", async () => {
  for (const [code, tries] of [[403, 1], [429, 3]] as const) {
    const s = setup({records: [rec()], fail: (m: string) => (m === "sendMessage" ? {ok: false, error_code: code, description: "x"} : null)});
    try {
      for (let i = 0; i < 3; i++) await s.run(NOW + i * 60_000);
      assert.equal(s.posts().length, tries);
    } finally { s.restore(); }
  }
});
