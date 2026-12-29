import assert from "node:assert/strict";
import {test} from "node:test";
import {parseEther} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import {handleUpdate} from "../src/bot";
import {tradeCron} from "../src/trade";
import {getUser, walletKey, walletsOf} from "../src/trade/store";
import {pack} from "../src/trade/ui";
import {setup, st, USER} from "./core";

type X = ReturnType<typeof setup>;
const ws = (x: X) => walletsOf(x.db, USER);
const ns = async (x: X) => (await ws(x)).map((w) => w.n);
const last = (x: X) => x.texts().at(-1)!;
const buttons = (x: X) => JSON.stringify(x.calls.filter((c) => c.body.reply_markup).at(-1)!.body.reply_markup);
const btn = (x: X, re: RegExp) => re.exec(buttons(x))?.[0];
const yes = (x: X, extra?: any) => x.tap(btn(x, /t:dk:[0-9a-f]{8}/)!, extra);
const alertText = (x: X) => String(x.calls.filter((c) => c.method === "answerCallbackQuery").at(-1)!.body.text);
async function make(n: number) {
  const x = setup();
  await x.say("/fleet");
  for (let k = 2; k <= n; k++) await x.tap(`t:wn:${k}`);
  return x;
}

test("delete one wallet: asks first, once, then it can come back with the same key and history", async () => {
  const x = await make(4);
  try {
    const before = await ws(x);
    const key = walletKey(x.d.env, (await getUser(x.db, USER, 3))!);
    x.s.core.set(before[2].address.toLowerCase(), parseEther("50"));
    await x.tap(pack("g", st("b", "10", 500, 3)));
    assert.equal((await x.trades())!.at(-1)!.w, 3);
    // Emptied again.
    x.s.core.set(before[2].address.toLowerCase(), parseEther("0.03"));
    x.s.tokens.set(before[2].address.toLowerCase(), 0n);
    await x.tap("t:wu:3");
    await x.tap("t:wal");
    assert.match(buttons(x), /Delete wallet/);
    await x.tap("t:d");
    assert.match(buttons(x), /t:dn:1"/, "wallet 1 too");
    await x.tap("t:dn:3");
    assert.match(last(x), /Delete 1 wallet\?/);
    assert.ok(last(x).includes(before[2].address));
    assert.deepEqual(await ns(x), [1, 2, 3, 4], "nothing before the yes");
    const k = btn(x, /t:dk:[0-9a-f]{8}/)!;
    await Promise.all([x.tap(k), x.tap(k)]);
    assert.deepEqual(await ns(x), [1, 2, 4]);
    assert.equal((await getUser(x.db, USER))!.n, 1, "trades with wallet 1 now");
    // The free number is used again, and the new wallet has nothing of the old one.
    await x.tap("t:wal");
    assert.match(buttons(x), /t:wn:3/);
    await x.tap("t:wn:3");
    const fresh = (await ws(x)).find((w) => w.n === 3)!;
    assert.notEqual(fresh.address, before[2].address);
    assert.equal((await x.trades())!.filter((t) => t.w === 3).length, 0);
    // Its number is taken, so the old one comes back as 5.
    await x.tap("t:dl");
    const r = btn(x, /t:dr:\d+/)!;
    await Promise.all([x.tap(r), x.tap(r)]);
    await x.tap(r);
    assert.deepEqual(await ns(x), [1, 2, 3, 4, 5]);
    const back = (await getUser(x.db, USER, 5))!;
    assert.equal(back.address, before[2].address);
    assert.equal(walletKey(x.d.env, back), key);
    assert.equal(privateKeyToAccount(key).address, back.address);
    assert.ok((await x.trades())!.some((t) => t.w === 5), "with its history");
  } finally {
    x.web.restore();
  }
});

test("whole fleet: wallets with coins stay, also when coins come in after the question; Undo brings all back", async () => {
  const x = await make(20);
  try {
    const all = await ws(x);
    // Never traded by this person: only a token the bot has seen.
    await x.say("0x9bef3427e345dede701f75d3255e8e329df7e7fe");
    x.s.core.set(all[4].address.toLowerCase(), parseEther("5"));
    x.s.tokens.set(all[6].address.toLowerCase(), 10n);
    await x.tap("t:da");
    assert.match(last(x), /Delete 17 wallets\?/);
    assert.match(last(x), /<b>5<\/b>: 5 CORE/);
    assert.match(last(x), /<b>7<\/b>: tokens/);
    assert.ok(last(x).length < 4096);
    x.s.core.set(all[8].address.toLowerCase(), parseEther("5"));
    await yes(x);
    assert.deepEqual(await ns(x), [1, 5, 7, 9]);
    assert.match(last(x), /16 wallets deleted[\s\S]*coins came in: 9/);
    await x.tap("t:fd1");
    assert.match(buttons(x), /t:fd9.*t:fd5/, "the arrows skip the gaps");
    await x.tap(/t:dz:\d+/.exec(JSON.stringify(x.calls.map((c) => c.body.reply_markup)))![0]);
    assert.deepEqual(await ws(x), all, "exactly as before");
    x.s.core.clear();
    x.s.tokens.clear();
    await x.tap("t:da");
    await yes(x);
    assert.deepEqual(await ns(x), [1]);
    await x.tap("t:ft20");
    assert.equal((await ns(x)).length, 20);
    // No room: nothing is lost.
    await x.tap("t:dl");
    await x.tap(btn(x, /t:dr:\d+/)!);
    assert.match(last(x), /can't come back now/);
    assert.equal((await x.db.prepare("SELECT COUNT(*) AS n FROM trade_gone").first<{n: number}>())!.n, 19);
  } finally {
    x.web.restore();
  }
});

test("ticked ones; auto buy and ticks forget a deleted wallet; groups and other people can't", async () => {
  const x = await make(4);
  try {
    await x.tap("t:f-all");
    await x.tap("t:ds");
    assert.match(alertText(x), /Tick the wallets first/);
    await x.tap("t:f+2");
    await x.tap("t:f+3");
    await x.tap("t:au");
    await x.db.prepare("UPDATE auto_buy SET active = 1, own = ?, wallets = 6").bind(JSON.stringify([{n: 2, amt: "5"}, {n: 3, amt: "6"}])).run();
    await x.tap("t:ds");
    assert.match(last(x), /Delete 2 wallets\?/);
    const extra = {from: {id: 99}};
    await yes(x, extra);
    await yes(x, {message: {message_id: 5, chat: {id: -100500, type: "supergroup"}}});
    await handleUpdate(x.d, {callback_query: {id: "o", from: {id: 43}, data: btn(x, /t:dk:[0-9a-f]{8}/), message: {message_id: 9, chat: {id: 43, type: "private"}}}});
    assert.deepEqual(await ns(x), [1, 2, 3, 4]);
    await x.tap("t:ds");
    await yes(x);
    assert.deepEqual(await ns(x), [1, 4]);
    assert.match(last(x), /Auto buy is off now/);
    assert.deepEqual({...(await x.db.prepare("SELECT active, own, wallets FROM auto_buy WHERE user_id = ?").bind(String(USER)).first())!}, {active: 0, own: "", wallets: 0});
    assert.deepEqual((await x.db.prepare("SELECT n FROM fleet_sel WHERE user_id = ?").bind(String(USER)).all<{n: number}>()).results!.map((r) => r.n), []);
  } finally {
    x.web.restore();
  }
});

test("nothing is deleted while an order runs or when balances can't be read; keys go for good after 30 days", async () => {
  const x = await make(3);
  try {
    // A token the bot knows, so there is something to ask about.
    await x.say("0x9bef3427e345dede701f75d3255e8e329df7e7fe");
    await x.tap("t:dn:2");
    const k = btn(x, /t:dk:[0-9a-f]{8}/)!;
    await x.db.prepare("INSERT INTO fleet_jobs (id, user_id, plan, created_at) VALUES ('j', ?, '{}', 1)").bind(String(USER)).run();
    await x.tap(k);
    assert.match(last(x), /still going through/);
    await x.db.prepare("DELETE FROM fleet_jobs").run();
    const real = x.d.client.multicall;
    x.d.client.multicall = async (q: any) => (q.contracts[0].functionName === "balanceOf" ? q.contracts.map(() => ({status: "failure"})) : real(q));
    await x.tap(k);
    assert.match(last(x), /nothing was changed/);
    assert.deepEqual(await ns(x), [1, 2, 3]);
    x.d.client.multicall = real;
    await x.tap("t:dn:2");
    await yes(x);
    assert.deepEqual(await ns(x), [1, 3]);
    const left = async () => (await x.db.prepare("SELECT COUNT(*) AS n FROM trade_gone").first<{n: number}>())!.n;
    x.d.now = Date.now() + 29 * 86_400_000;
    await tradeCron(x.d);
    assert.equal(await left(), 1);
    x.d.now = Date.now() + 31 * 86_400_000;
    await tradeCron(x.d);
    assert.equal(await left(), 0);
  } finally {
    x.web.restore();
  }
});

test("wallet 1: replaced by a new empty one that keeps the referrals; Undo puts the old one back", async () => {
  const x = await make(1);
  try {
    const [old] = await ws(x);
    const w = old.address.toLowerCase();
    const key = walletKey(x.d.env, (await getUser(x.db, USER, 1))!);
    await x.tap("t:ref");
    const link = /start=(r_[0-9a-f]+)/.exec(last(x))![1];
    x.s.core.set(w, parseEther("50"));
    await x.tap(pack("g", st("b", "10")));
    await x.tap("t:dn:1");
    assert.match(last(x), /There are coins in this wallet[\s\S]*<b>1<\/b>: .*CORE \+ tokens/, "coins in it: a warning first");
    assert.ok(!/t:dk:/.test(buttons(x)));
    x.s.core.set(w, 0n);
    x.s.tokens.set(w, 0n);
    // A token from outside is named, so nobody loses it by surprise.
    x.s.others.set("0x" + "ab".repeat(20), {name: "Homer", symbol: "HOM", decimals: 18, has: new Map([[w, parseEther("5")]])});
    x.s.moved.push({token: "0x" + "ab".repeat(20), to: w, block: x.s.head - 50});
    await x.db.prepare("INSERT INTO trades (req, user_id, side, status, ref_by, ref_state, ref_at, created_at) VALUES ('r', '77', 'buy', 'done', ?, 'sent', ?, 1)").bind(String(USER), Date.now()).run();
    await x.tap("t:wal");
    await x.tap("t:d");
    await x.tap("t:dn:1");
    assert.match(last(x), /Delete 1 wallet\?[\s\S]*Tokens in it:<\/b> 5 HOM[\s\S]*new, empty Wallet 1/);
    await yes(x);
    assert.match(last(x), /still going through/, "earnings are on their way to it");
    await x.db.prepare("DELETE FROM trades WHERE req = 'r'").run();
    await x.tap("t:dn:1");
    const k = btn(x, /t:dk:[0-9a-f]{8}/)!;
    await Promise.all([x.tap(k), x.tap(k)]);
    const [now] = await ws(x);
    assert.deepEqual(await ns(x), [1]);
    assert.notEqual(now.address, old.address);
    assert.ok(x.texts().some((t) => /new Wallet 1/.test(t) && t.includes(now.address)));
    const u = (await getUser(x.db, USER))!;
    assert.equal(privateKeyToAccount(walletKey(x.d.env, u)).address, now.address, "the new key opens the new wallet");
    assert.equal((await x.trades())!.filter((t) => t.w === 1).length, 0, "nothing of the old one");
    await x.tap("t:ref");
    assert.ok(last(x).includes(link) && last(x).includes(now.address), "same link, paid to the new wallet");
    assert.equal((await x.db.prepare("SELECT COUNT(*) AS n FROM trade_gone").first<{n: number}>())!.n, 1);
    await x.tap(/t:dz:\d+/.exec(JSON.stringify(x.calls.map((c) => c.body.reply_markup)))![0]);
    assert.deepEqual(await ws(x), [old]);
    assert.equal(walletKey(x.d.env, (await getUser(x.db, USER, 1))!), key);
    assert.ok((await x.trades())!.some((t) => t.w === 1), "with its history");
    // The one that was there meanwhile isn't lost.
    assert.equal((await x.db.prepare("SELECT address FROM trade_gone").first<{address: string}>())!.address, now.address);
  } finally {
    x.web.restore();
  }
});

test("everything at once; the old wallet 1 comes back beside a new one that is in use, and into a full fleet", async () => {
  const x = await make(20);
  try {
    const before = await ws(x);
    await x.tap("t:da");
    assert.match(last(x), /Delete 19 wallets\?/, "the whole fleet leaves wallet 1");
    await x.tap("t:d");
    await x.tap("t:dw");
    assert.match(last(x), /Delete 20 wallets\?/);
    assert.ok(last(x).length < 4096);
    await yes(x);
    assert.match(last(x), /20 wallets deleted<\/b> \(1–20\)\. You have 1 wallet now/);
    assert.deepEqual(await ns(x), [1]);
    const z = () => [...JSON.stringify(x.calls.map((c) => c.body.reply_markup)).matchAll(/t:dz:\d+/g)].at(-1)![0];
    await x.tap(z());
    assert.deepEqual(await ws(x), before, "all as before");
    // Only wallet 1, with nineteen others: Undo still finds room.
    await x.tap("t:dn:1");
    await yes(x);
    await x.tap(z());
    assert.deepEqual(await ws(x), before);
    // The new one has coins: it stays wallet 1 and the old one gets a free number.
    await x.tap("t:dw");
    await yes(x);
    const [now] = await ws(x);
    x.s.core.set(now.address.toLowerCase(), parseEther("9"));
    await x.tap(z());
    const all = await ws(x);
    assert.equal(all[0].address, now.address);
    assert.equal(all.length, 20);
    const gone = (await x.db.prepare("SELECT address FROM trade_gone").all<{address: string}>()).results!.map((r) => r.address);
    for (const w of before) assert.ok(all.some((a) => a.address === w.address) || gone.includes(w.address), "no key is lost");
  } finally {
    x.web.restore();
  }
});

test("key not safe: a new wallet 1 at once, with coins in the old one, which stays reachable under another number", async () => {
  const x = await make(3);
  try {
    const [old, two, three] = await ws(x);
    const w = old.address.toLowerCase();
    const key = walletKey(x.d.env, (await getUser(x.db, USER, 1))!);
    x.s.core.set(w, parseEther("50"));
    await x.tap(pack("g", st("b", "10")));
    await x.tap("t:f+all");
    await x.tap("t:au");
    await x.db.prepare("UPDATE auto_buy SET active = 1, own = '', wallets = 1").run();
    await x.tap("t:dn:1");
    assert.match(last(x), /There are coins in this wallet/);
    assert.match(buttons(x), /t:dq/, "the way out is offered here");
    await x.tap("t:dq");
    assert.match(last(x), /becomes <b>Wallet 4/);
    const k = btn(x, /t:dj:[0-9a-f]{8}/)!;
    await x.tap(k, {from: {id: 99}});
    assert.equal((await ws(x))[0].address, old.address);
    await Promise.all([x.tap(k), x.tap(k)]);
    const all = await ws(x);
    assert.deepEqual(all.slice(1).map((w) => ({...w})), [{...two}, {...three}, {n: 4, address: old.address}]);
    assert.notEqual(all[0].address, old.address);
    assert.equal(privateKeyToAccount(walletKey(x.d.env, (await getUser(x.db, USER, 1))!)).address, all[0].address);
    assert.equal(walletKey(x.d.env, (await getUser(x.db, USER, 4))!), key);
    assert.equal((await getUser(x.db, USER))!.address, all[0].address, "trades with the new one");
    assert.deepEqual((await x.trades())!.map((t) => t.w), [4], "its history goes with it");
    assert.equal((await x.db.prepare("SELECT active FROM auto_buy").first<{active: number}>())!.active, 0, "auto buy doesn't use the old one");
    assert.ok(!(await x.db.prepare("SELECT n FROM fleet_sel").all<{n: number}>()).results!.some((r) => r.n === 1));
    // The coins come out with the buttons under the message.
    await x.tap("t:wc:core:4");
    await x.tap("t:to:1");
    await x.tap("t:wa:100");
    await x.yes();
    assert.ok(x.s.core.get(all[0].address.toLowerCase())! > parseEther("39"));
    // Twenty wallets: says what to do.
    await x.tap("t:ft20");
    await x.tap("t:dq");
    assert.match(last(x), /Delete an empty one first/);
  } finally {
    x.web.restore();
  }
});

test("their choice: a wallet with coins goes after its own warning, once, and can still come back", async () => {
  const x = await make(3);
  try {
    const before = await ws(x);
    const [one, two] = before.map((w) => w.address.toLowerCase());
    x.s.core.set(one, parseEther("7"));
    x.s.core.set(two, parseEther("5"));
    // One wallet: what is in it, then the warning, then yes.
    await x.tap("t:dn:2");
    await x.tap(btn(x, /t:dh:[0-9a-f]{8}/)!);
    assert.match(last(x), /Delete 1 wallet with coins in it\?[\s\S]*5 CORE[\s\S]*You lose the coins too/);
    assert.match(buttons(x), /Yes, delete 1 wallet and the coins/);
    assert.deepEqual(await ns(x), [1, 2, 3], "not before the yes");
    const k = btn(x, /t:dk:[0-9a-f]{8}/)!;
    await Promise.all([x.tap(k), x.tap(k)]);
    assert.deepEqual(await ns(x), [1, 3]);
    assert.equal(x.s.core.get(two), parseEther("5"), "nothing was sent anywhere");
    const z = () => [...JSON.stringify(x.calls.map((c) => c.body.reply_markup)).matchAll(/t:dz:\d+/g)].at(-1)![0];
    await x.tap(z());
    assert.deepEqual(await ws(x), before);
    // The plain yes still leaves the ones with coins, everything goes only with the other button.
    await x.tap("t:dw");
    assert.match(last(x), /Delete 1 wallet\?[\s\S]*Not deleted, there are coins in them/);
    await x.tap(btn(x, /t:dh:[0-9a-f]{8}/)!);
    assert.match(last(x), /Delete 3 wallets, some with coins in them\?/);
    await yes(x);
    assert.deepEqual(await ns(x), [1]);
    assert.notEqual((await ws(x))[0].address.toLowerCase(), one);
    await x.tap(z());
    assert.deepEqual(await ws(x), before, "all back, with wallet 1 in its place");
    // An old button does nothing.
    await x.tap(k);
    assert.match(last(x), /too old/);
  } finally {
    x.web.restore();
  }
});
