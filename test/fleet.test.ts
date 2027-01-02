import assert from "node:assert/strict";
import {test} from "node:test";
import {parseEther} from "viem";
import {handleUpdate} from "../src/bot";
import {fleetCron, tradeCron} from "../src/trade";
import {FEE_WALLET} from "../src/trade/engine";
import {ranges, readEach} from "../src/trade/fleet";
import {pack} from "../src/trade/ui";
import {CURVE, E18, setup, st, TOKEN, USER} from "./core";

type X = ReturnType<typeof setup>;
const OUT = "0x52908400098527886E0F7030069857D2E4169EE7";
/** All wallets in order, lower case. */
const wallets = async (x: X) => [(await x.wallet())!, ...((await x.db.prepare("SELECT address FROM trade_wallets WHERE user_id = ? ORDER BY n").bind(String(USER)).all<{address: string}>()).results ?? []).map((w) => w.address.toLowerCase())];
/** `n` wallets with `each` CORE, all ticked. */
async function fleet(x: X, n: number, each: string) {
  await x.say("/fleet");
  for (let k = (await wallets(x)).length + 1; k <= n; k++) await x.tap(`t:wn:${k}`);
  const ws = await wallets(x);
  for (const w of ws) x.s.core.set(w, parseEther(each));
  await x.tap("t:f+all");
  return ws;
}
const buttons = (x: X) => JSON.stringify(x.calls.filter((c) => c.body.reply_markup).at(-1)!.body.reply_markup);
/** Taps the newest "Yes, go". */
const go = (x: X, extra?: any) => {
  const all = [...x.calls.map((c) => JSON.stringify(c.body.reply_markup ?? "")).join("").matchAll(/t:fk:[0-9a-f]{8}/g)];
  return x.tap(all.at(-1)![0], extra);
};
const buys = (x: X) => x.s.sent.filter((t) => t.to.toLowerCase() === CURVE);
const done = (x: X) => x.texts().at(-1)!;

test("amounts for many wallets: read exactly, or not at all", () => {
  assert.deepEqual(readEach("20"), {all: "20"});
  assert.deepEqual(readEach("1,500.5 CORE"), {all: "1500.5"});
  assert.deepEqual(readEach("30%"), {all: "30%"});
  assert.deepEqual(readEach("1=20 2=15,\n3-5: 7.5"), {each: [{n: 1, amt: "20"}, {n: 2, amt: "15"}, {n: 3, amt: "7.5"}, {n: 4, amt: "7.5"}, {n: 5, amt: "7.5"}]});
  assert.deepEqual(readEach("1=20,2=15"), {each: [{n: 1, amt: "20"}, {n: 2, amt: "15"}]});
  for (const bad of ["", "0", "abc", "-5", "1=0", "1=20 1=30", "1-3=5 2=6", "5-3=1", "0=5", "1=20 hello", "101%", "1=101%", "1=2.5.5", "1e5", "1=1e5", "100=5", "1=1,500"]) assert.equal(readEach(bad), null, bad);
  assert.equal(ranges([3, 1, 2, 7, 9, 10]), "1–3, 7, 9, 10");
});

test("make it 20: only the missing wallets are added, also when tapped twice at once", async () => {
  const x = setup();
  try {
    await x.say("/fleet");
    await x.tap("t:wn:2");
    const before = await wallets(x);
    await Promise.all([x.tap("t:ft20"), x.tap("t:ft20")]);
    const ws = await wallets(x);
    assert.equal(ws.length, 20);
    assert.equal(new Set(ws).size, 20);
    assert.deepEqual(ws.slice(0, 2), before, "the wallets I had stay the same");
    assert.ok(x.texts().some((t) => /18 new wallets made/.test(t)));
    await x.tap("t:ft20");
    assert.equal((await wallets(x)).length, 20);
    assert.ok(!/Make it/.test(buttons(x)));
    // Telegram's limits: 64 characters a button, 8 buttons a row, 4096 characters a message.
    await x.tap("t:wal");
    await x.tap("t:wu:20");
    await x.say(TOKEN);
    await x.tap("t:wd");
    await x.tap("t:wc:core:20");
    await x.tap("t:f+all");
    await x.tap(pack("f", st("b", "20")));
    for (const c of x.calls) {
      const m = typeof c.body.reply_markup === "string" ? JSON.parse(c.body.reply_markup) : c.body.reply_markup;
      for (const row of m?.inline_keyboard ?? []) {
        assert.ok(row.length <= 8);
        for (const b of row) assert.ok(!b.callback_data || Buffer.byteLength(b.callback_data) <= 64, b.callback_data);
      }
      assert.ok(String(c.body.text ?? "").length < 4096);
    }
  } finally {
    x.web.restore();
  }
});

test("buy in 20 wallets with one yes: every wallet once, 1% fee from each, one result", async () => {
  const x = setup();
  try {
    await x.say("/fleet");
    await x.tap("t:ft20");
    const ws = await fleet(x, 20, "30");
    await x.tap("t:fb");
    await x.say(TOKEN);
    assert.match(done(x), /BUY ROADSTER with my fleet[\s\S]*20 wallets ticked: 1–20/);
    await x.tap(pack("f", st("b", "20")));
    assert.match(done(x), /Together: <b>400 CORE/);
    await x.tap(pack("h", st("b", "20")));
    assert.match(done(x), /Buy ROADSTER in 20 wallets\?[\s\S]*Each: <b>20 CORE<\/b>[\s\S]*Together: <b>400 CORE/);
    assert.equal(x.s.sent.length, 0, "nothing before the yes");
    await go(x, {id: "same"});
    await go(x, {id: "same"});
    await go(x);
    assert.equal(buys(x).length, 20);
    assert.deepEqual(new Set(buys(x).map((t) => t.from)), new Set(ws));
    const got = ((20n * E18 * 99n) / 100n) * 990n;
    for (const w of ws) {
      assert.equal(x.s.tokens.get(w), got);
      assert.equal(x.s.core.get(w), 10n * E18);
    }
    assert.equal(x.s.core.get(FEE_WALLET), 4n * E18, "1% of 400");
    const ends = x.texts().filter((t) => /Bought/.test(t));
    assert.equal(ends.length, 1);
    assert.match(ends[0], /Bought 392,040 ROADSTER[\s\S]*Spent: 400 CORE[\s\S]*In 20 of 20 wallets/);
    // The every-minute jobs find nothing left to do.
    const n = [x.s.sent.length, x.calls.length];
    await Promise.all([tradeCron(x.d), fleetCron(x.d)]);
    assert.equal(x.s.sent.length, n[0]);
    assert.ok(!x.texts().slice(-3).some((t, i, a) => /Bought/.test(t) && a.indexOf(t) !== i));

    // Sell half from all.
    await x.tap(pack("h", st("s", "50")));
    assert.match(done(x), /Sell ROADSTER from 20 wallets\?[\s\S]*Each: <b>50%/);
    await go(x);
    await fleetCron(x.d, 4_000, 10);
    for (const w of ws) assert.equal(x.s.tokens.get(w), got / 2n);
    assert.ok(x.texts().some((t) => /Sold 196,020 ROADSTER[\s\S]*From 20 of 20/.test(t)));
    assert.ok((await x.trades()).every((t) => t.status === "done" && t.fee_state === "sent"));
  } finally {
    x.web.restore();
  }
});

test("fewer wallets, and a different amount for each; wallets that can't are left out and named", async () => {
  const x = setup();
  try {
    const ws = await fleet(x, 5, "30");
    await x.tap("t:f-2");
    await Promise.all([x.tap("t:f-4"), x.tap("t:f-5")]);
    x.s.core.set(ws[2], 5n * E18);
    await x.tap(pack("h", st("b", "10")));
    assert.match(done(x), /in 1 wallet\?[\s\S]*Left out, not enough CORE[^\n]*: 3/);
    await x.tap(pack("k", st("b", "")));
    await x.say("1=20 2=15 4-5=7.5");
    assert.match(done(x), /in 4 wallets\?[\s\S]*1: <b>20 CORE<\/b> each[\s\S]*4, 5: <b>7.5 CORE<\/b> each[\s\S]*Together: <b>50 CORE/);
    await go(x);
    assert.deepEqual(ws.map((w) => Number(x.s.core.get(w)! / 10n ** 17n)), [100, 150, 50, 225, 225]);
    await x.tap(pack("k", st("b", "")));
    await x.say("1=5 9=5");
    assert.match(done(x), /don't have wallet 9/);
    await x.tap("t:f-all");
    await x.tap(pack("h", st("b", "10")));
    assert.match(String(x.calls.filter((c) => c.method === "answerCallbackQuery").at(-1)!.body.text), /Tick the wallets/);
    assert.equal(buys(x).length, 4);
  } finally {
    x.web.restore();
  }
});

test("one wallet fails: the others go on, and only the failed one is tried again", async () => {
  const x = setup();
  try {
    const ws = await fleet(x, 4, "30");
    x.s.broken.add(ws[1]);
    await x.tap(pack("h", st("b", "10")));
    await go(x);
    const end = x.texts().find((t) => /Bought/.test(t))!;
    assert.match(end, /In 3 of 4 wallets[\s\S]*Wallet 2: The price kept moving, so the network turned it down/);
    x.s.broken.clear();
    await x.tap(/t:fr:[0-9a-f]{8}/.exec(JSON.stringify(x.calls.filter((c) => /t:fr:/.test(JSON.stringify(c.body))).at(-1)!.body))![0]);
    assert.match(done(x), /in 1 wallet\?[\s\S]*Wallets: 2/);
    await go(x);
    assert.equal(new Set(ws.map((w) => x.s.tokens.get(w))).size, 1, "all hold the same now");
    assert.equal(x.s.core.get(FEE_WALLET), 4n * (E18 / 10n), "no fee for the failed try");
  } finally {
    x.web.restore();
  }
});

test("distribute: from the mother wallet to the ticked ones, a number, different numbers, or all of it", async () => {
  const x = setup();
  try {
    const ws = await fleet(x, 8, "0");
    x.s.core.set(ws[0], 200n * E18);
    await x.tap("t:fd");
    assert.match(done(x), /Step 1 of 3[\s\S]*mother wallet: <b>Wallet 1</);
    await x.tap("t:fu1");
    assert.match(done(x), /Step 2 of 3[\s\S]*CORE or a token/);
    await x.tap("t:fh1");
    assert.match(done(x), /Step 3 of 3[\s\S]*Wallet 1 with 200 CORE[\s\S]*8 wallets<\/b> \(1–8\), Wallet 1 too/);
    await x.say("50");
    assert.match(done(x), /350 CORE together[\s\S]*can share up to/);
    await x.say("9");
    assert.match(done(x), /Give CORE to 7 wallets\?[\s\S]*From: <b>Wallet 1[\s\S]*Together: <b>63 CORE/);
    await go(x);
    assert.deepEqual(ws.map((w) => x.s.core.get(w)! / E18), [137n, 9n, 9n, 9n, 9n, 9n, 9n, 9n]);
    assert.ok(x.texts().some((t) => /Shared 63 CORE[\s\S]*To 7 of 7/.test(t)));
    assert.equal(x.s.core.get(FEE_WALLET), undefined, "moving my own CORE has no fee");
    await x.tap("t:fh1");
    await x.say("2=20 3=1");
    await go(x);
    assert.deepEqual(ws.slice(0, 4).map((w) => x.s.core.get(w)! / E18), [116n, 29n, 10n, 9n]);
    // Always wallet 1 to begin with, also while I trade with another one. Another can be picked.
    await x.tap("t:wu:2");
    await x.tap("t:fd");
    assert.match(done(x), /mother wallet: <b>Wallet 1</);
    await x.tap("t:fd2");
    assert.match(done(x), /mother wallet: <b>Wallet 2</);
    await x.tap("t:fg2-2"); // without wallet 2 itself: it gives all of it away
    const mine = x.s.core.get(ws[1])!;
    await x.tap("t:fe50:2");
    assert.match(done(x), /Together: <b>14\.\d+ CORE/);
    await x.tap("t:fh2");
    assert.match(buttons(x), /25% equal.*50% equal.*Max equal.*Custom/);
    await x.tap("t:fe25:2");
    assert.match(done(x), /Together: <b>7\.\d+ CORE/);
    assert.equal(x.s.core.get(ws[1]), mine);
    await x.tap("t:fe100:2");
    await go(x);
    assert.ok(x.s.core.get(ws[1])! < E18 && x.s.core.get(ws[0])! > 119n * E18 && x.s.core.get(ws[7])! > 13n * E18);
  } finally {
    x.web.restore();
  }
});

test("send CORE and tokens from many wallets: to one of mine, or to an address, never to a token", async () => {
  const x = setup();
  try {
    const ws = await fleet(x, 4, "30");
    await x.tap(pack("h", st("b", "10")));
    await go(x);
    await x.tap("t:foc");
    assert.match(buttons(x), /CORE · .*My tokens/);
    await x.tap("t:fl:0");
    assert.match(buttons(x), /ROADSTER · 39,20/);
    await x.tap(`t:fn:${TOKEN.slice(2)}`);
    await x.tap("t:fa100");
    await x.say(TOKEN);
    assert.match(done(x), /token's address/);
    await x.tap("t:fw1");
    assert.match(done(x), /from 3 wallets\?[\s\S]*your Wallet 1[\s\S]*Left out, it is the wallet that receives: 1/);
    await go(x);
    assert.deepEqual(ws.map((w) => x.s.tokens.get(w)! / E18), [39204n, 0n, 0n, 0n]);
    await x.tap("t:fs");
    await x.tap("t:fn:core");
    await x.say("5");
    await x.say(OUT);
    assert.match(done(x), /Send CORE from 4 wallets\?[\s\S]*Together: <b>20 CORE[\s\S]*can't be undone/);
    await go(x);
    assert.equal(x.s.core.get(OUT.toLowerCase()), 20n * E18);
    await x.tap("t:fs");
    await x.tap("t:fn:core");
    await x.tap("t:fa100");
    await x.say(OUT);
    await go(x);
    assert.ok(ws.every((w) => x.s.core.get(w)! < E18 / 10n));
    assert.ok((await x.trades()).every((t) => t.status === "done"));
  } finally {
    x.web.restore();
  }
});

test("/withdraw: with one wallet it asks what to send; with more it starts with the wallets", async () => {
  const x = setup();
  try {
    await x.fund("30");
    await x.say("/withdraw");
    assert.match(done(x), /Step 1 of 3[\s\S]*What do you want to send/);
    const ws = await fleet(x, 3, "30");
    await x.tap("t:f-all");
    await x.say("/withdraw");
    assert.match(done(x), /Step 1 of 4[\s\S]*Select wallets[\s\S]*none yet/);
    // One wallet only.
    await x.tap("t:fo+2");
    await x.tap("t:foc");
    assert.match(done(x), /Step 2 of 4[\s\S]*From: 1 wallet \(2\)/);
    await x.tap("t:fn:core");
    await x.tap("t:fa100");
    assert.match(buttons(x), /Paste a wallet address","callback_data":"t:fp"/);
    await x.tap("t:fp");
    assert.match(buttons(x), /force_reply/);
    await x.say(OUT);
    await go(x);
    assert.ok(x.s.core.get(ws[1])! < E18 / 10n);
    assert.deepEqual([x.s.core.get(ws[0]), x.s.core.get(ws[2])], [30n * E18, 30n * E18], "the others keep theirs");
    // All of them, from the button.
    await x.tap("t:wd");
    await x.tap("t:fo+all");
    await x.tap("t:foc");
    await x.tap("t:fn:core");
    await x.tap("t:fa100");
    await x.say(OUT);
    await go(x);
    assert.ok(x.s.core.get(OUT.toLowerCase())! > 89n * E18 && ws.every((w) => x.s.core.get(w)! < E18 / 10n));
  } finally {
    x.web.restore();
  }
});

test("/distribute, from the menu: step 1 with the wallets; with one wallet it offers to make more", async () => {
  const x = setup();
  try {
    await x.fund("30");
    await x.say("/distribute");
    assert.match(done(x), /only one wallet[\s\S]*Make more/);
    assert.match(buttons(x), /Make it 20/);
    await fleet(x, 3, "30");
    for (const typed of ["/distribute", "/Distribute"]) {
      await x.say(typed);
      assert.match(done(x), /Distribute<\/b> · Step 1 of 3[\s\S]*Select wallets[\s\S]*mother wallet: <b>Wallet 1/);
    }
    assert.equal(x.s.sent.length, 0);
  } finally {
    x.web.restore();
  }
});

test("the menu shows the total CORE of all wallets; with one wallet only its own balance", async () => {
  const x = setup();
  try {
    await x.fund("30");
    await x.say("/start");
    assert.match(done(x), /30 CORE/);
    assert.doesNotMatch(done(x), /Total/);
    const ws = await fleet(x, 3, "30");
    x.s.core.set(ws[2], 1_000n * E18);
    await x.say("/start");
    assert.match(done(x), /Wallet 1: <b>30 CORE<[\s\S]*Total in your 3 wallets: <b>1,060 CORE<\/b>/);
    await x.tap("t:wu:3");
    await x.tap("t:menu");
    assert.match(done(x), /Wallet 3: <b>1,000 CORE<[\s\S]*Total in your 3 wallets: <b>1,060 CORE/);
  } finally {
    x.web.restore();
  }
});

test("cut off in the middle: the every-minute job finishes the rest, nothing twice, and nothing else starts meanwhile", async () => {
  const x = setup({hold: true});
  try {
    const ws = await fleet(x, 12, "30");
    await x.tap(pack("h", st("b", "10")));
    const real = Date.now;
    let skew = 0;
    Date.now = () => real() + skew;
    const run = go(x);
    while (buys(x).length < 5) await new Promise((r) => setTimeout(r, 20));
    skew = 60_000;
    await run;
    Date.now = real;
    assert.equal(buys(x).length, 5, "no new ones while the first are unclear");
    await tradeCron(x.d);
    await x.tap(pack("g", st("b", "5")));
    assert.ok(x.texts().some((t) => /still confirming/.test(t)));
    // One was cut off before its transaction was saved.
    await x.db.prepare("INSERT INTO trades (req, user_id, w, side, job, created_at) SELECT 'f:' || id || ':6', user_id, 6, 'buy', id, 1 FROM fleet_jobs").run();
    x.s.hold = false;
    await Promise.all([fleetCron(x.d, 4_000, 10), fleetCron(x.d, 4_000, 10)]);
    assert.equal(buys(x).length, 12);
    assert.equal(new Set(buys(x).map((t) => t.from)).size, 12);
    assert.ok(ws.every((w) => x.s.core.get(w) === 20n * E18));
    assert.equal(x.s.core.get(FEE_WALLET), 12n * (E18 / 10n));
    assert.equal(x.texts().filter((t) => /Bought/.test(t)).length, 1);
  } finally {
    x.web.restore();
  }
});

test("only my own wallets: another person can't see, confirm or repeat my order", async () => {
  const x = setup();
  try {
    await fleet(x, 3, "30");
    await x.tap(pack("h", st("b", "10")));
    const k = /t:fk:([0-9a-f]{8})/.exec(buttons(x))![1];
    const other = (data: string, chat = 43) => handleUpdate(x.d, {callback_query: {id: `o${data}`, from: {id: 43}, data, message: {message_id: 9, chat: {id: chat, type: "private"}}}});
    await other(`t:fk:${k}`);
    await other(`t:fk:${k}`, USER);
    await other(`t:fr:${k}`);
    await other("t:f+all");
    assert.equal(x.s.sent.length, 0);
    assert.equal((await x.db.prepare("SELECT COUNT(*) AS n FROM fleet_sel WHERE user_id = '43'").first<{n: number}>())!.n, 1);
    await go(x);
    assert.equal(buys(x).length, 3);
  } finally {
    x.web.restore();
  }
});

test("distribute with nothing ticked: tick on the same page, see what each gets, tap a part, confirm", async () => {
  const x = setup();
  try {
    const ws = await fleet(x, 20, "0");
    x.s.core.set(ws[0], parseEther("1000"));
    await x.tap("t:f-all");
    await x.tap("t:fd");
    assert.match(done(x), /Step 1 of 3[\s\S]*Select wallets/);
    await x.tap("t:fu1");
    assert.match(String(x.calls.filter((c) => c.method === "answerCallbackQuery").at(-1)!.body.text), /Select at least one other wallet/);
    assert.ok(!/equal/.test(buttons(x)) && /t:fg1\+2"/.test(buttons(x)) && /t:fg1\+1"/.test(buttons(x)));
    await x.tap("t:fg1+2");
    await x.tap("t:fg1+3");
    assert.match(done(x), /2 wallets<\/b> \(2, 3\)/);
    await x.tap("t:fh1");
    assert.match(done(x), /Step 3 of 3[\s\S]*How much/);
    assert.match(buttons(x), /25% equal · (125|124\.\d+) CORE each.*Max equal.*Custom/);
    await x.tap("t:fg1-3");
    assert.match(done(x), /1 wallet<\/b> \(2\)/);
    await x.tap("t:fg1+all");
    assert.match(done(x), /Selected: <b>20 wallets<\/b> \(1–20\), Wallet 1 too/);
    await x.tap("t:fg1-1");
    assert.match(done(x), /19 wallets<\/b> \(2–20\), not Wallet 1/);
    for (const row of JSON.parse(buttons(x)).inline_keyboard) assert.ok(row.length <= 8 && row.every((b: {callback_data: string}) => b.callback_data.length <= 64));
    // One part after another: each time a new summary, nothing is sent before the yes.
    const before = x.s.sent.length;
    await x.tap("t:fe25:1");
    assert.match(done(x), /Give CORE to 19 wallets\?[\s\S]*Together: <b>249\.\d+ CORE[\s\S]*Wallet 1 keeps: 750/);
    await x.tap("t:fe50:1");
    assert.match(done(x), /Together: <b>499\.\d+ CORE/);
    // Custom: an amount, or a part.
    await x.tap("t:fx1");
    assert.match(done(x), /How much CORE\?/);
    await x.say("10%");
    assert.match(done(x), /Together: <b>99\.\d+ CORE/);
    await x.tap("t:fx1");
    await x.say("3");
    assert.match(done(x), /Together: <b>57 CORE/);
    await x.tap("t:fe100:1");
    assert.match(done(x), /Together: <b>999\.\d+ CORE/);
    assert.equal(x.s.sent.length, before);
    await go(x);
    for (let i = 0; i < 6 && x.s.core.get(ws[19])! === 0n; i++) await fleetCron(x.d);
    assert.ok(ws.slice(1).every((w) => x.s.core.get(w)! > parseEther("52")), "Max reached all nineteen");
    assert.ok(x.s.core.get(ws[0])! < E18);
    await x.tap("t:fh1");
    assert.match(done(x), /too little CORE to share/);
    assert.ok(!/equal/.test(buttons(x)));
  } finally {
    x.web.restore();
  }
});

test("distribute with one wallet: offers to make more", async () => {
  const x = setup();
  try {
    await x.say("/fleet");
    await x.tap("t:fd");
    assert.match(done(x), /only one wallet/);
    assert.match(buttons(x), /t:ft5"/);
  } finally {
    x.web.restore();
  }
});

test("distribute a token: pick it on the page, share it equally or as typed, one transfer after another", async () => {
  const x = setup();
  try {
    const ws = await fleet(x, 8, "0");
    const t = TOKEN.slice(2).toLowerCase();
    const OTHER = `0x${"ab".repeat(20)}`;
    x.s.others.set(OTHER, {name: "Homer", symbol: "HOM", decimals: 6, has: new Map([[ws[0], 700_000_000n]])});
    x.s.moved.push({token: OTHER, to: ws[0], block: x.s.head - 50});
    // Bought here, so the bot knows it.
    x.s.core.set(ws[0], 20n * E18);
    await x.tap("t:f-all");
    await x.tap("t:f+1");
    await x.tap(pack("h", st("b", "10")));
    await go(x);
    x.s.tokens.set(ws[0], 8000n * E18);
    await x.tap("t:f-all");
    await x.tap("t:fg1+2");
    await x.tap("t:fu1");
    assert.match(buttons(x), /CORE · .*My tokens/);
    await x.tap("t:fm1:0");
    assert.match(buttons(x), /ROADSTER · 8,000/);
    assert.match(buttons(x), /HOM · 700/, "also one sent in from outside");
    await x.tap(`t:fh1:${t}`);
    assert.match(done(x), /Distribute ROADSTER[\s\S]*Step 3 of 3[\s\S]*Wallet 1 with 8,000 ROADSTER[\s\S]*1 wallet<[\s\S]*How much/);
    await x.tap("t:fg1+all");
    await x.tap(`t:fh1:${t}`);
    assert.match(done(x), /Between: <b>8 wallets/);
    assert.match(buttons(x), /Max equal · 1,000 ROADSTER each/);
    await x.tap("t:fg1-1");
    await x.tap(`t:fh1:${t}`);
    assert.match(buttons(x), /25% equal · 285\.\d+ ROADSTER each/);
    for (const b of JSON.parse(buttons(x)).inline_keyboard.flat()) assert.ok(b.callback_data.length <= 64, b.callback_data);
    await x.tap(`t:fe50:1:${t}`);
    assert.match(done(x), new RegExp(`Give ROADSTER to 7 wallets\\?[^]*${TOKEN}`, "i"), "with the token's address");
    assert.match(done(x), /Together: <b>3,999\.\d+ ROADSTER[\s\S]*Wallet 1 keeps: 4,000[\s\S]*No CORE yet in: 2–8/);
    const core = x.s.core.get(ws[0])!;
    await go(x);
    assert.ok(ws.slice(1).every((w) => x.s.tokens.get(w)! > 571n * E18), "everyone got it");
    assert.equal(x.s.core.get(FEE_WALLET)! <= E18 / 10n, true, "no fee for sharing");
    assert.equal(x.s.core.get(ws[0]), core, "no CORE was shared");
    assert.ok(x.texts().some((m) => /Shared 3,999\.\d+ ROADSTER|Shared 4,000 ROADSTER/.test(m)));
    // Max gives all of it; typed amounts and parts work too.
    await x.tap(`t:fe100:1:${t}`);
    await go(x);
    assert.ok(x.s.tokens.get(ws[0])! < E18);
    x.s.tokens.set(ws[0], 1000n * E18);
    await x.tap(`t:fx1:${t}`);
    assert.match(done(x), /How much ROADSTER\?/);
    await x.say("9 CORE");
    assert.match(done(x), /You picked a token, not CORE/);
    await x.say("70%");
    assert.match(done(x), /Each: <b>100 ROADSTER/);
    await x.tap(`t:fx1:${t}`);
    await x.say("2=5 3=7.5");
    const before = [x.s.tokens.get(ws[1])!, x.s.tokens.get(ws[2])!];
    await go(x);
    assert.deepEqual([x.s.tokens.get(ws[1])! - before[0], x.s.tokens.get(ws[2])! - before[1]], [5n * E18, (15n * E18) / 2n]);
    await x.tap(`t:fx1:${t}`);
    await x.say("500");
    assert.match(done(x), /3,500 ROADSTER together[\s\S]*can share up to <b>98\d/);
    // A token with six digits, found by its address.
    await x.tap("t:fm1:0");
    await x.say(OTHER);
    assert.match(done(x), /Distribute HOM[\s\S]*Step 3 of 3/);
    assert.match(buttons(x), /Max equal · 100 HOM each/);
    await x.tap(`t:fe100:1:${OTHER.slice(2)}`);
    await go(x);
    assert.ok(ws.slice(1).every((w) => x.s.others.get(OTHER)!.has.get(w) === 100_000_000n));
    // "Sell" under it: with the wallets that got it.
    await x.tap(/t:fq:[0-9a-f]{8}/.exec(buttons(x))![0]);
    assert.match(done(x), /SELL HOM with my fleet[\s\S]*7 wallets ticked: 2–8/);
    // Without CORE for the network fees nothing starts.
    x.s.core.set(ws[0], 0n);
    const sent = x.s.sent.length;
    await x.tap(`t:fe25:1:${t}`);
    assert.match(done(x), /pays the network fee of each transfer and needs about/);
    assert.equal(x.s.sent.length, sent);
  } finally {
    x.web.restore();
  }
});

test("equal means wallet 1 too: 40 CORE in 20 wallets is 2 for each", async () => {
  const x = setup();
  try {
    const ws = await fleet(x, 20, "0");
    x.s.core.set(ws[0], 40n * E18);
    await x.tap("t:fh1");
    assert.match(buttons(x), /Max equal · 2 CORE each/);
    await x.tap("t:fe100:1");
    assert.match(done(x), /Split CORE equally between 20 wallets\?[\s\S]*Wallets: 1–20[\s\S]*Each: <b>2 CORE[\s\S]*Together: <b>40 CORE[\s\S]*Wallet 1 keeps: 2 CORE\. The network fees are paid from this/);
    await go(x);
    for (let i = 0; i < 6 && x.s.core.get(ws[19])! === 0n; i++) await fleetCron(x.d);
    assert.deepEqual(ws.map((w) => x.s.core.get(w)), ws.map(() => 2n * E18));
    assert.ok(x.texts().some((t) => /Shared 38 CORE[\s\S]*To 19 of 19 wallets\. Wallet 1 kept its equal part/.test(t)));
    // Half of it, and so little that the fees matter: it never asks for more than there is.
    x.s.core.set(ws[0], 40n * E18);
    await x.tap("t:fe50:1");
    assert.match(done(x), /Each: <b>1 CORE[\s\S]*Together: <b>20 CORE[\s\S]*Wallet 1 keeps: 21 CORE/);
    x.s.core.set(ws[0], parseEther("0.4"));
    await x.tap("t:fe100:1");
    assert.match(done(x), /Split CORE equally between 20 wallets\?/);
  } finally {
    x.web.restore();
  }
});

test("withdraw from the fleet, step by step: coin, wallets, amount, address, then one yes", async () => {
  const x = setup();
  const alert = () => String(x.calls.filter((c) => c.method === "answerCallbackQuery").at(-1)!.body.text ?? "");
  try {
    const ws = await fleet(x, 20, "10");
    await x.tap("t:f-all");
    await x.tap("t:fs");
    assert.match(done(x), /Step 1 of 4[\s\S]*Select wallets[\s\S]*none yet[\s\S]*Next/);
    assert.match(buttons(x), /t:fo\+1".*Select all.*Next: CORE or token/);
    assert.ok(!/25%|Paste|My tokens/.test(buttons(x)), "one question at a time");
    await x.tap("t:foc");
    assert.match(alert(), /Select at least one wallet/);
    await x.tap("t:fo+all");
    assert.match(done(x), /<b>20 wallets<\/b> \(1–20\) with 199\.\d+ CORE/);
    await x.tap("t:fo-3");
    assert.match(done(x), /19 wallets<\/b> \(1, 2, 4–20\)/);
    await x.tap("t:foc");
    assert.match(done(x), /Step 2 of 4[\s\S]*✅ From: 19 wallets[\s\S]*CORE or a token/);
    await x.tap("t:fn:core");
    assert.match(done(x), /Step 3 of 4[\s\S]*✅ From: 19 wallets[\s\S]*How much from each/);
    assert.match(buttons(x), /25% · 47\.\d+ CORE.*50% · 94\.\d+ CORE.*Max · 189\.\d+ CORE.*Custom/);
    await x.tap("t:fa50");
    assert.match(done(x), /Step 4 of 4[\s\S]*✅ Amount: 50% from each wallet[\s\S]*Where should it go/);
    assert.match(buttons(x), /Paste a wallet address.*one of my wallets/);
    // Back goes one step at a time, and another amount can be taken.
    await x.tap("t:back");
    assert.match(done(x), /Step 3 of 4/);
    await x.tap("t:back");
    assert.match(done(x), /Step 2 of 4[\s\S]*19 wallets/);
    await x.tap("t:fn:core");
    await x.tap("t:fac");
    await x.say("5");
    assert.match(done(x), /Step 4 of 4[\s\S]*✅ Amount: 5 CORE from each wallet/);
    await x.say(OUT);
    assert.match(done(x), /Send CORE from 19 wallets\?[\s\S]*Each: <b>5 CORE[\s\S]*Last step/);
    assert.equal(x.s.sent.length, 0);
    // Max to one of my own: collects it all there.
    await x.tap("t:fn:core");
    await x.tap("t:fa100");
    await x.tap("t:fow");
    assert.match(buttons(x), /t:fw20"/);
    await x.tap("t:fw1");
    assert.match(done(x), /Send CORE from 18 wallets\?[\s\S]*your Wallet 1/);
    await go(x);
    for (let i = 0; i < 6 && x.s.core.get(ws[19])! > E18; i++) await fleetCron(x.d);
    assert.ok(x.s.core.get(ws[0])! > 189n * E18);
    assert.equal(x.s.core.get(ws[2]), 10n * E18, "not ticked, not touched");
    assert.equal(x.s.core.get(OUT.toLowerCase()), undefined);
  } finally {
    x.web.restore();
  }
});

test("withdraw from one wallet with twenty: amount first, then the address or one of my wallets", async () => {
  const x = setup();
  try {
    const ws = await fleet(x, 20, "0");
    x.s.core.set(ws[0], 10n * E18);
    await x.tap("t:wc:core:1");
    assert.match(done(x), /Step 2 of 3[\s\S]*How much/);
    assert.match(buttons(x), /25% · 2\.\d+ CORE.*Max · .*Custom/);
    assert.ok(!/➡️/.test(buttons(x)), "no list of numbers yet");
    await x.tap("t:wa:50");
    assert.match(done(x), /Step 3 of 3[\s\S]*✅ Amount: (5|4\.99\d*) CORE[\s\S]*Where should it go/);
    await x.tap("t:tw");
    assert.match(buttons(x), /➡️ 2.*➡️ 20/);
    await x.tap("t:tb");
    assert.match(done(x), /Step 3 of 3[\s\S]*✅ Amount/);
    await x.tap("t:tw");
    await x.tap("t:to:20");
    assert.match(done(x), /Send (5|4\.99\d*) CORE\?[\s\S]*Last step/);
    assert.equal(x.s.sent.length, 0);
    await x.yes();
    assert.ok(x.s.core.get(ws[19])! > 49n * (E18 / 10n));
  } finally {
    x.web.restore();
  }
});

test("a moving price: 14 wallets buy and sell at 1% slippage, all at the first try, no network fee lost", async () => {
  const x = setup({moves: true});
  try {
    const ws = await fleet(x, 14, "1000");
    await x.tap(pack("h", st("b", "900", 100)));
    assert.match(done(x), /MEV protection: on/);
    await go(x);
    await fleetCron(x.d, 0);
    assert.ok(x.texts().some((t) => /Bought[\s\S]*In 14 of 14/.test(t)), done(x));
    assert.equal(buys(x).length, 14);
    await x.tap(pack("h", st("s", "100", 100)));
    await go(x);
    await fleetCron(x.d, 0);
    assert.ok(x.texts().some((t) => /Sold[\s\S]*From 14 of 14/.test(t)), done(x));
    assert.ok(ws.every((w) => x.s.tokens.get(w) === 0n));
    assert.equal(buys(x).length, 28, "each wallet sent its sell once");
    assert.equal(x.s.reverted, 0);
  } finally {
    x.web.restore();
  }
});

test("somebody trades in between: that wallet gets a new price by itself, and every wallet still trades once", async () => {
  const x = setup({moves: true});
  try {
    const ws = await fleet(x, 5, "1000");
    // The third one finds a price 3% higher than it was told.
    x.s.outside = [() => {}, () => {}, () => void (x.s.y = (x.s.y * 97n) / 100n)];
    await x.tap(pack("h", st("b", "100", 500)));
    await go(x);
    await fleetCron(x.d, 0);
    assert.ok(x.texts().some((t) => /In 5 of 5/.test(t)), done(x));
    assert.ok(x.s.reverted >= 1);
    const ok = (await x.trades()).filter((t: any) => t.status === "done");
    assert.deepEqual(ok.map((t: any) => t.w).sort(), [1, 2, 3, 4, 5]);
    assert.equal(x.s.core.get(FEE_WALLET), 5n * E18, "the bot fee once for each trade that happened");
    for (const w of ws) assert.ok((x.s.tokens.get(w) ?? 0n) > 0n);
  } finally {
    x.web.restore();
  }
});

test("the price falls far below what was agreed: the rest stops and nothing more is sent", async () => {
  const x = setup({moves: true});
  try {
    await fleet(x, 10, "1000");
    x.s.outside = [() => {}, () => {}, () => {}, () => {}, () => void 0, () => {}];
    x.s.outside[4] = () => void (x.s.y = x.s.y / 2n);
    await x.tap(pack("h", st("b", "100", 500)));
    await go(x);
    await fleetCron(x.d, 0);
    const end = x.texts().find((t) => /In \d+ of 10/.test(t))!;
    assert.match(end, /In 4 of 10[\s\S]*The price moved too much since you chose this/);
    assert.equal(x.s.reverted, 1, "only the one that was already on its way");
  } finally {
    x.web.restore();
  }
});
