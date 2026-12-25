import assert from "node:assert/strict";
import {test} from "node:test";
import {addWatch, handleUpdate, parseCommand, parseStart, parseUsd, type Deps} from "../src/bot";
import {chatWatches} from "../src/db";
import {ensureToken, markMemeko} from "../src/market";
import {env, fakeClient, fakeTelegram, memoryD1, mockFetch} from "./helpers";

const GROUP = "-1001234567890";
const ADMIN = 42;
const USER = 7;
const ROADSTER = "0x9bef3427e345dede701f75d3255e8e329df7e7fe";
const OTHER = "0x5555555555555555555555555555555555555555";
const PAIR = "0x2d2198b540785e7df4aa80aeac6fe026bfeb8e9c";
const WCORE = "0x40375c92d9faf44d2f9db9bd9ba41a3317a2404f";

const routes = {
  
  "/api/tokens?q=": {tokens: []},
  "/pools?page=1": {data: []},
};

function setup() {
  const db = memoryD1();
  const {tg, calls} = fakeTelegram({admins: [ADMIN]});
  const {client} = fakeClient({curves: [ROADSTER], 
    tokens: {[ROADSTER]: {name: "Roadster", symbol: "ROADSTER", decimals: 18, supply: 10n ** 27n}, [OTHER]: {name: "Other", symbol: "OTH", decimals: 18, supply: 10n ** 24n}},
    pools: {[PAIR]: [ROADSTER, WCORE]},
  });
  const d: Deps = {env: env(db), db, tg, client};
  return {d, db, calls};
}
const group = (from: number, text: string) => ({message: {message_id: 1, chat: {id: Number(GROUP), type: "supergroup", title: "Roadster"}, from: {id: from}, text}});
const dm = (from: number, extra: Record<string, unknown>) => ({message: {message_id: 2, chat: {id: from, type: "private"}, from: {id: from}, ...extra}});
const cb = (from: number, data: string) => ({callback_query: {id: "q", from: {id: from}, data, message: {message_id: 9, chat: {id: from}}}});
const sends = (calls: {method: string; body: any}[], chat: string) => calls.filter((c) => c.method === "sendMessage" && String(c.body.chat_id) === chat);

test("command parsing", () => {
  assert.deepEqual(parseCommand("/add@RoadsterBuyBot 0xabc", "RoadsterBuyBot"), {cmd: "add", args: ["0xabc"], rest: "0xabc"});
  assert.equal(parseCommand("/add@safeguard", "RoadsterBuyBot"), null, "commands for other bots are ignored");
  assert.deepEqual(parseCommand("/LIST"), {cmd: "list", args: [], rest: ""});
  assert.equal(parseCommand("hello"), null);
  assert.deepEqual(parseStart("g-1001234567890"), {kind: "g", chat: "-1001234567890"});
  assert.equal(parseStart("g-1; drop"), null);
  assert.equal(parseUsd("$1,500"), 1500);
  assert.equal(parseUsd("abc"), null);
  assert.equal(parseUsd("-5"), null);
});

test("/add in a group gives the Add Token button that opens the bot privately", async () => {
  const m = mockFetch(routes);
  try {
    const {d, calls} = setup();
    await handleUpdate(d, group(ADMIN, "/add"));
    const s = sends(calls, GROUP).at(-1)!;
    assert.match(s.body.text, /Tap below to add your token/);
    assert.equal(s.body.reply_markup.inline_keyboard[0][0].url, `https://t.me/RoadsterBuyBot?start=g${GROUP}`);
  } finally {
    m.restore();
  }
});

test("non-admins can't add tokens in a group", async () => {
  const m = mockFetch(routes);
  try {
    const {d, db, calls} = setup();
    await handleUpdate(d, group(USER, `/add ${ROADSTER}`));
    assert.match(sends(calls, GROUP).at(-1)!.body.text, /Only admins/);
    assert.equal((await chatWatches(db, GROUP)).length, 0);
  } finally {
    m.restore();
  }
});

test("private setup: start link → send CA → tracking + settings → toggles and values", async () => {
  const m = mockFetch(routes);
  try {
    const {d, db, calls} = setup();
    await handleUpdate(d, dm(ADMIN, {text: `/start g${GROUP}`}));
    assert.match(sends(calls, String(ADMIN)).at(-1)!.body.text, /Send the token address to track on <b>Core<\/b>/);

    await handleUpdate(d, dm(ADMIN, {text: ROADSTER}));
    const added = sends(calls, String(ADMIN)).at(-1)!;
    assert.match(added.body.text, /\$ROADSTER<\/b> \| Now tracking all pairs/);
    assert.match(added.body.text, /\(memeko bonding curve\)/);
    assert.match(sends(calls, GROUP).at(-1)!.body.text, /Buy alerts for \$ROADSTER are on/);
    const [w] = await chatWatches(db, GROUP);
    assert.equal(w.token, ROADSTER);
    const tok = await db.prepare("SELECT * FROM tokens WHERE address = ?").bind(ROADSTER).first<any>();
    assert.equal(tok.memeko, 1);
    assert.equal(tok.target, "10000000000000000000000");

    // Toggle sells on with a button.
    await handleUpdate(d, cb(ADMIN, `w:${w.id}:sells`));
    assert.equal((await chatWatches(db, GROUP))[0].sells, 1);
    assert.ok(calls.some((c) => c.method === "editMessageText"));

    // Min buy: tap, then type the amount.
    await handleUpdate(d, cb(ADMIN, `w:${w.id}:minbuy`));
    await handleUpdate(d, dm(ADMIN, {text: "$15"}));
    assert.equal((await chatWatches(db, GROUP))[0].min_usd, 15);

    // Media: reply with a GIF.
    await handleUpdate(d, cb(ADMIN, `w:${w.id}:media`));
    await handleUpdate(d, dm(ADMIN, {animation: {file_id: "GIF123"}}));
    const after = (await chatWatches(db, GROUP))[0];
    assert.equal(after.media_type, "animation");
    assert.equal(after.media_id, "GIF123");
    assert.ok(sends(calls, String(ADMIN)).some((c) => /Media set for \$ROADSTER\. Every buy alert shows this now\./.test(c.body.text)));

    // Emoji, source cycle, pause.
    await handleUpdate(d, cb(ADMIN, `w:${w.id}:emoji`));
    await handleUpdate(d, dm(ADMIN, {text: "🔥"}));
    await handleUpdate(d, cb(ADMIN, `w:${w.id}:source`));
    await handleUpdate(d, cb(ADMIN, `w:${w.id}:pause`));
    const last = (await chatWatches(db, GROUP))[0];
    assert.equal(last.emoji, "🔥");
    assert.equal(last.source, "curve");
    assert.equal(last.paused, 1);
  } finally {
    m.restore();
  }
});

test("a non-admin can't change settings with buttons or deep links", async () => {
  const m = mockFetch(routes);
  try {
    const {d, db, calls} = setup();
    const r = await addWatch(d, GROUP, ROADSTER);
    assert.ok(!("error" in r));
    const id = (await chatWatches(db, GROUP))[0].id;
    await handleUpdate(d, cb(USER, `w:${id}:sells`));
    assert.equal((await chatWatches(db, GROUP))[0].sells, 0);
    await handleUpdate(d, dm(USER, {text: `/start g${GROUP}`}));
    assert.match(sends(calls, String(USER)).at(-1)!.body.text, /Only admins/);
    // Typing a CA without a session does nothing.
    await handleUpdate(d, dm(USER, {text: OTHER}));
    assert.equal((await chatWatches(db, GROUP)).length, 1);
  } finally {
    m.restore();
  }
});

test("adding by ticker, all, any Core token, and a bad address", async () => {
  const m = mockFetch(routes);
  try {
    const {d, db} = setup();
    await markMemeko(db, {address: ROADSTER, block: 1});
    await ensureToken(db, d.client, ROADSTER);
    const t = await addWatch(d, GROUP, "$roadster");
    assert.ok(!("error" in t) && t.watch.token === ROADSTER);
    const all = await addWatch(d, GROUP, "all");
    assert.ok(!("error" in all) && all.watch.token === "*");
    const other = await addWatch(d, GROUP, OTHER);
    assert.ok(!("error" in other) && other.watch.symbol === "OTH" && !other.memeko);
    const bad = await addWatch(d, GROUP, "0x9999999999999999999999999999999999999999");
    assert.ok("error" in bad && /isn't a token on Core/.test(bad.error));
    const none = await addWatch(d, GROUP, "$NOPE");
    assert.ok("error" in none && /No memeko token called \$NOPE/.test(none.error));
    assert.equal((await chatWatches(db, GROUP)).length, 3);
  } finally {
    m.restore();
  }
});

test("bot removed from a chat → its tokens are dropped", async () => {
  const m = mockFetch(routes);
  try {
    const {d, db} = setup();
    await addWatch(d, GROUP, ROADSTER);
    await handleUpdate(d, {my_chat_member: {chat: {id: Number(GROUP)}, new_chat_member: {status: "kicked"}}});
    assert.equal((await chatWatches(db, GROUP)).length, 0);
  } finally {
    m.restore();
  }
});

test("/remove and /list in the group", async () => {
  const m = mockFetch(routes);
  try {
    const {d, db, calls} = setup();
    await addWatch(d, GROUP, ROADSTER);
    await handleUpdate(d, group(USER, "/list"));
    assert.match(sends(calls, GROUP).at(-1)!.body.text, /\$ROADSTER/);
    await handleUpdate(d, group(ADMIN, "/remove $roadster"));
    assert.equal((await chatWatches(db, GROUP)).length, 0);
  } finally {
    m.restore();
  }
});

test("private /start: short welcome with buttons, then the group/channel picker; commands on a button", async () => {
  const m = mockFetch(routes);
  try {
    const {d, calls} = setup();
    await handleUpdate(d, dm(USER, {text: "/start"}));
    const [welcome, pick] = sends(calls, String(USER)).slice(-2);
    assert.match(welcome.body.text, /Get started[\s\S]*1️⃣[\s\S]*3️⃣ Send the token address/);
    assert.ok(welcome.body.text.split("\n").length <= 12, "short");
    const btns = welcome.body.reply_markup.inline_keyboard.flat();
    assert.ok(btns.some((b: any) => b.url === "https://t.me/RoadsterBuyBot?startgroup=true"));
    assert.ok(btns.some((b: any) => b.callback_data === "h:menu"));
    assert.ok(pick.body.reply_markup.keyboard.flat().some((b: any) => b.request_chat));
    await handleUpdate(d, cb(USER, "h:all"));
    const help = sends(calls, String(USER)).at(-1)!.body.text;
    for (const h of ["<b>Setup</b>", "<b>Filters</b>", "<b>Look</b>", "<b>Other</b>", "/minbuy 15", "/mev on or off"]) assert.ok(help.includes(h), h);
  } finally {
    m.restore();
  }
});
