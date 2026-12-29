import assert from "node:assert/strict";
import {test} from "node:test";
import {parseEther} from "viem";
import {handleUpdate} from "../src/bot";
import {fleetCron} from "../src/trade";
import {setPending} from "../src/trade/store";
import {CURVE, E18, LINK, setup, TOKEN, USER} from "./core";

type X = ReturnType<typeof setup>;
const wallets = async (x: X) => [(await x.wallet())!, ...((await x.db.prepare("SELECT address FROM trade_wallets WHERE user_id = ? ORDER BY n").bind(String(USER)).all<{address: string}>()).results ?? []).map((w) => w.address.toLowerCase())];
const buys = (x: X) => x.s.sent.filter((t) => t.to.toLowerCase() === CURVE);
const alert = (x: X) => String(x.calls.filter((c) => c.method === "answerCallbackQuery").at(-1)!.body.text ?? "");
/** `n` wallets with 2 CORE, auto buy ready with 1.5 CORE each. */
async function ready(x: X, n: number, on = true) {
  await x.say("/autobuy");
  for (let k = 2; k <= n; k++) await x.tap(`t:wn:${k}`);
  const ws = await wallets(x);
  for (const w of ws) x.s.core.set(w, parseEther("2"));
  await x.tap("t:au+all");
  await x.tap("t:auc");
  await x.say("1.5");
  if (on) await x.tap("t:auon");
  return ws;
}
/** Forgets the last paste, so the next one isn't a double paste. */
const later = (x: X) => x.db.prepare("DELETE FROM meta WHERE key LIKE 'autolast:%'").run();

test("off until turned on; then a pasted address buys in every chosen wallet, without a question", async () => {
  const x = setup();
  try {
    await x.say("/start");
    assert.ok(x.texts().some((t) => /Roadster Trade<\/b> · Auto buy 🔴 OFF\nThe fastest/.test(t)), "nothing picked, no amount");
    await x.say("/autobuy");
    assert.match(x.texts().at(-1)!, /Auto buy: OFF 🔴/);
    await x.tap("t:auon");
    assert.match(alert(x), /how much CORE/, "not without an amount");
    const ws = await ready(x, 20, false);
    assert.match(x.texts().at(-1)!, /Wallets: <b>1–20<[\s\S]*Each wallet: <b>1.5 CORE<[\s\S]*spends up to: <b>30 CORE/);
    await x.say(TOKEN);
    assert.equal(x.s.sent.length, 0, "off: the normal card");
    await x.tap("t:auon");
    assert.match(x.texts().at(-1)!, /Auto buy: ON/);
    await x.say(TOKEN);
    await fleetCron(x.d, 3_000, 10);
    assert.equal(buys(x).length, 20);
    assert.ok(ws.every((w) => x.s.core.get(w) === E18 / 2n && x.s.tokens.get(w)! > 0n));
    assert.equal(x.texts().filter((t) => /Bought[\s\S]*Spent: 30 CORE[\s\S]*20 of 20/.test(t)).length, 1);
    assert.ok(!x.calls.some((c) => /t:fk:/.test(JSON.stringify(c.body))), "nothing to confirm");
    await x.say("/start");
    assert.ok(x.texts().some((t) => /Roadster Trade<\/b> · Auto buy 🟢 ON\n⚡ One paste buys for 1\.50* CORE × 20 wallets = <b>30 CORE<\/b>/.test(t)));
    // Sell under the result: with the wallets that bought.
    const sell = /t:fq:[0-9a-f]{8}/.exec(x.calls.map((c) => JSON.stringify(c.body.reply_markup ?? "")).join(""))![0];
    await x.tap("t:f-all");
    await x.tap(sell);
    assert.match(x.texts().at(-1)!, /SELL ROADSTER with my fleet[\s\S]*20 wallets ticked/);
    await x.tap("t:auoff");
    await x.tap("t:menu");
    assert.match(x.texts().at(-1)!, /Auto buy 🔴 OFF\n⚡ When on, one paste buys for 1\.50* CORE × 20 wallets = <b>30 CORE</);
    // Its own amount per wallet, and one wallet only.
    await x.tap("t:aue");
    await x.say("1=2 2-3=5");
    await x.tap("t:menu");
    assert.match(x.texts().at(-1)!, /buys for <b>12 CORE<\/b> in 3 wallets/);
    await x.tap("t:aue");
    await x.say("1=2");
    await x.tap("t:menu");
    assert.match(x.texts().at(-1)!, /buys for <b>2 CORE<\/b>\n/);
    await later(x);
    await x.say(TOKEN);
    assert.equal(buys(x).length, 20);
  } finally {
    x.web.restore();
  }
});

test("only a bare address or link buys: no ticker, command, group link, longer or forwarded text", async () => {
  const x = setup();
  try {
    await ready(x, 1);
    await x.say("$ROADSTER");
    await x.say(`/trade ${TOKEN}`);
    await x.say(`/start b_${TOKEN}`);
    await x.say(`look at ${TOKEN}`);
    await handleUpdate(x.d, {message: {message_id: 900, chat: {id: USER, type: "private"}, from: {id: USER}, text: TOKEN, forward_origin: {type: "user"}}});
    await handleUpdate(x.d, {message: {message_id: 901, chat: {id: -100500, type: "supergroup"}, from: {id: USER}, text: TOKEN}});
    await x.say(TOKEN, 43); // another person: theirs is off
    await x.say("0x1111111111111111111111111111111111111111");
    assert.equal(x.s.sent.length, 0);
    await x.say(LINK);
    assert.equal(buys(x).length, 1, "a link by itself does");
  } finally {
    x.web.restore();
  }
});

test("an answer never buys: withdrawing a token, also when that question is old", async () => {
  const x = setup();
  try {
    await ready(x, 2);
    await x.tap("t:wd");
    await x.say(TOKEN);
    await x.tap("t:f+all");
    await x.tap("t:fs");
    await x.say(TOKEN);
    for (const page of ["t:foc", "t:fd1", "t:fu1", "t:fm1:0", "t:f-all", "t:fs", "t:fd"]) {
      await x.tap(page);
      if (page !== "t:f-all") await x.say(TOKEN);
    }
    await setPending(x.db, USER, {t: "wtoken", w: 1}, Date.now() - 20 * 60_000);
    await x.say(TOKEN);
    await x.tap("t:auc");
    await x.say(TOKEN);
    assert.equal(x.s.sent.length, 0);
    // Tapping Buy and pasting is a buy.
    await x.tap("t:buy");
    await x.say(TOKEN);
    assert.equal(buys(x).length, 2);
  } finally {
    x.web.restore();
  }
});

test("delivered twice buys once; the same token pasted again asks first", async () => {
  const x = setup();
  try {
    await ready(x, 1);
    const m = {message: {message_id: 700, chat: {id: USER, type: "private"}, from: {id: USER}, text: TOKEN}};
    await handleUpdate(x.d, m);
    const n = x.calls.length;
    await handleUpdate(x.d, m);
    assert.equal(buys(x).length, 1);
    assert.equal(x.calls.length, n, "and says nothing");
    x.s.core.set((await x.wallet())!, 2n * E18);
    await x.say(TOKEN);
    assert.equal(buys(x).length, 1);
    assert.match(x.texts().at(-1)!, /Auto buy stopped[\s\S]*a moment ago[\s\S]*Buy ROADSTER in 1 wallet/);
    await x.tap(/t:fk:[0-9a-f]{8}/.exec(JSON.stringify(x.calls.at(-1)!.body))![0]);
    assert.equal(buys(x).length, 2);
  } finally {
    x.web.restore();
  }
});

test("own amounts per wallet, wallets without enough left out and named, and off when nothing is left", async () => {
  const x = setup();
  try {
    const ws = await ready(x, 4);
    await x.tap("t:aue");
    await x.say("1=1 2-3=0.5 9=1");
    assert.match(x.texts().at(-1)!, /don't have wallet 9/);
    await x.say("1=1 2-3=0.5");
    assert.match(x.texts().at(-1)!, /1: <b>1 CORE<\/b> each[\s\S]*2, 3: <b>0.5 CORE<\/b> each[\s\S]*up to: <b>2 CORE/);
    x.s.core.set(ws[2], 0n);
    await x.say(TOKEN);
    assert.deepEqual(ws.map((w) => Number(x.s.core.get(w)! / 10n ** 17n)), [10, 15, 0, 20]);
    assert.ok(x.texts().some((t) => /Bought[\s\S]*2 of 2 wallets[\s\S]*Left out, not enough CORE[^\n]*: 3/.test(t)));
    await x.tap("t:aum1");
    await Promise.all([1, 2, 3, 4].map((n) => x.tap(`t:au-${n}`)));
    assert.match(x.texts().at(-1)!, /Auto buy: OFF[\s\S]*none yet/);
  } finally {
    x.web.restore();
  }
});
