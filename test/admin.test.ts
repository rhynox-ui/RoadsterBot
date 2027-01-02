import assert from "node:assert/strict";
import {test} from "node:test";
import {getAddress, getCreate2Address, parseEther} from "viem";
import {handleUpdate} from "../src/bot";
import {setMeta} from "../src/db";
import {tradeCron} from "../src/trade";
import {FEE_WALLET, PAIR_SWAP} from "../src/trade/engine";
import {GROUP, setup, TOKEN, USER} from "./core";

const BOSS = 77;
async function room(code: string | null = "0x01") {
  const x = setup({
    fail: (m, b) =>
      m === "getChatMember" && String(b.chat_id) === GROUP ? {ok: true, result: {status: b.user_id === BOSS ? "creator" : b.user_id === 7 ? "administrator" : "member"}}
      : m === "getChatAdministrators" ? {ok: true, result: [{status: "administrator", user: {id: 7}}, {status: "creator", user: {id: BOSS}}]}
      : null,
  });
  x.d.client.getCode = async () => { if (code === null) throw new Error("offline"); return code === "" ? undefined : code; };
  await setMeta(x.db, "news:home", GROUP);
  return x;
}
const HOUR = 3600_000;

test("/admin: the owner sees the totals, the fees that came in and the admin wallet", async () => {
  const x = await room();
  try {
    await x.fund("10");
    await x.say("/trade", 50);
    x.s.core.set(FEE_WALLET, parseEther("9"));
    const add = (id: string, side: string, status: string, core: string, fee: string, o: {fs?: string; ref?: string; rs?: string; ago?: number} = {}) =>
      x.db.prepare("INSERT INTO trades (req, user_id, side, token, symbol, status, core, fee, fee_state, ref_fee, ref_state, created_at) VALUES (?, ?, ?, ?, 'ROADSTER', ?, ?, ?, ?, ?, ?, ?)")
        .bind(id, String(USER), side, TOKEN, status, String(parseEther(core)), String(parseEther(fee)), o.fs ?? "sent", String(parseEther(o.ref ?? "0")), o.rs ?? "", Date.now() - (o.ago ?? HOUR)).run();
    await add("a", "buy", "done", "100", "1", {ref: "0.2", rs: "paid"});
    await add("b", "sell", "done", "300", "3", {ago: 72 * HOUR});
    await add("c", "sell", "done", "600", "6", {ago: 900 * HOUR});
    await add("d", "buy", "done", "50", "0.5", {fs: "due"});
    await add("e", "buy", "failed", "999", "9");
    await add("f", "withdraw", "done", "5000", "0");
    await x.say("/admin", BOSS);
    const t = x.texts().at(-1)!;
    const part = (a: string, b: string) => t.slice(t.indexOf(a), t.indexOf(b));
    assert.match(t, /People: <b>2<\/b> \(\+2 in 24 hours\)/);
    assert.match(t, /Wallets: <b>2<\/b>, 1 with CORE\n🏦 CORE in all of them: 10 CORE/);
    // Withdrawals and failed trades are no volume; a fee counts once it was sent, without the referrer's part.
    assert.match(part("Last 24 hours", "Last 7 days"), /2 trades by 1 person\n📊 Traded: 150 CORE.*\n💰 Fees earned: <b>0\.800 CORE.*\n🎁 Paid to referrers: 0\.200 CORE.*\n⚠️ Not completed: 1/);
    assert.match(part("Last 7 days", "Since the start"), /3 trades.*\n📊 Traded: 450 CORE.*\n💰 Fees earned: <b>3\.8 CORE/);
    assert.match(part("Since the start", "Most traded"), /4 trades.*\n📊 Traded: 1,050 CORE.*\n💰 Fees earned: <b>9\.8 CORE/);
    assert.match(t, /1\. ROADSTER: 450 CORE, 3 trades/);
    assert.match(t, new RegExp(`<code>${FEE_WALLET}</code>\nBalance: 9 CORE`));
    assert.match(t, /USDT pairs: on ✅/);
    assert.ok(!t.includes(String(USER)) && !t.toLowerCase().includes((await x.wallet())!), "nobody's own wallet or id");
    assert.equal((await x.db.prepare("SELECT COUNT(*) AS n FROM trade_users").first<{n: number}>())!.n, 2, "asking makes no wallet");
  } finally {
    x.web.restore();
  }
});

test("/admin: nobody else gets it, by command or by button, not even the group's admins", async () => {
  const x = await room();
  try {
    await x.say("/admin");
    await x.say("/admin", 7);
    await x.tap("t:adm");
    assert.ok(x.texts().length && !x.texts().some((t) => /Fees earned|Admin/.test(t)));
    await x.db.prepare("DELETE FROM meta WHERE key = 'news:home'").run();
    await x.say("/admin", BOSS);
    assert.doesNotMatch(x.texts().at(-1)!, /Fees earned/);
  } finally {
    x.web.restore();
  }
});

test("/admin is only in the owner's menu, set once, and the pairs line never guesses", async () => {
  const x = await room("");
  try {
    await tradeCron(x.d);
    await tradeCron(x.d);
    const menus = x.calls.filter((c) => c.method === "setMyCommands").map((c) => c.body);
    const has = (m: any) => m.commands.some((c: any) => c.command === "admin");
    assert.deepEqual(menus.map((m) => [m.scope.type, m.scope.chat_id ?? 0, has(m)]), [["all_private_chats", 0, false], ["chat", BOSS, true]]);
    await x.say("/admin", BOSS);
    assert.match(x.texts().at(-1)!, /pairs: <b>off<\/b>/);
    x.d.client.getCode = async () => { throw new Error("offline"); };
    await x.say("/admin", BOSS);
    assert.doesNotMatch(x.texts().at(-1)!, /pairs/);
  } finally {
    x.web.restore();
  }
});

test("the saved id is the owner, also when somebody else created the group", async () => {
  const x = await room();
  try {
    await setMeta(x.db, "admin:id", "500");
    await x.say("/admin", BOSS);
    assert.doesNotMatch(x.texts().at(-1)!, /Fees earned/);
    await x.say("/admin", 500);
    assert.match(x.texts().at(-1)!, /Fees earned/);
    await tradeCron(x.d);
    assert.equal(x.calls.find((c) => c.method === "setMyCommands" && c.body.scope.type === "chat")!.body.scope.chat_id, 500);
    assert.equal(x.calls.find((c) => c.method === "deleteMyCommands")!.body.scope.chat_id, BOSS);
  } finally {
    x.web.restore();
  }
});

test("activity goes to the owner once: new people, trades, fees. Nothing old, nothing twice, and it can be turned off", async () => {
  const x = await room();
  try {
    await setMeta(x.db, "admin:id", "500");
    let k = 0;
    const add = (side: string, status: string, core: string, fee: string) =>
      x.db.prepare("INSERT INTO trades (req, user_id, side, token, symbol, status, core, fee, hash, created_at) VALUES (?, '42', ?, ?, 'ROADSTER', ?, ?, ?, '0x1', ?)").bind(`k${++k}`, side, TOKEN, status, String(parseEther(core)), String(parseEther(fee)), Date.now()).run();
    await x.fund("1");
    await add("buy", "done", "5", "0.05");
    const news = () => x.calls.filter((c) => c.method === "sendMessage" && /Bot activity/.test(c.body.text));
    await tradeCron(x.d);
    assert.equal(news().length, 0, "what was there before is not news");
    await x.say("/trade", 51);
    await add("buy", "done", "100", "1");
    await add("buy", "done", "50", "0.5");
    await add("sell", "done", "70", "0.7");
    await add("withdraw", "done", "20", "0");
    await add("buy", "failed", "9", "9");
    await add("buy", "sent", "400", "4");
    await add("sell", "done", "30", "0.3");
    await tradeCron(x.d);
    await tradeCron(x.d);
    assert.equal(news().length, 1);
    assert.equal(news()[0].body.chat_id, "500");
    assert.match(news()[0].body.text, /1 new person \(2 in all\)\n🟢 Bought <b>ROADSTER<\/b>: 150 CORE, 2 trades\n🔴 Sold <b>ROADSTER<\/b>: 70 CORE, 1 trade\n📤 Sent out of wallets: 1, 20 CORE\n⚠️ Not completed: 1\n💰 Fees: <b>2\.2 CORE/);
    await x.db.prepare("UPDATE trades SET status = 'done', fee_state = 'sent' WHERE status = 'sent'").run();
    await tradeCron(x.d);
    assert.equal(news().length, 2);
    assert.match(news()[1].body.text, /Bought <b>ROADSTER<\/b>: 400 CORE, 1 trade\n🔴 Sold <b>ROADSTER<\/b>: 30 CORE/);
    const press = (from: number) => handleUpdate(x.d, {callback_query: {id: `z${++k}`, from: {id: from}, data: "t:adn", message: {message_id: 9, chat: {id: from, type: "private"}}}});
    await press(42);
    await press(500);
    assert.match(JSON.stringify(x.calls.at(-1)!.body), /Activity messages: off/);
    await add("buy", "done", "1", "0.01");
    await tradeCron(x.d);
    await press(500);
    await tradeCron(x.d);
    assert.equal(news().length, 2, "off: quiet, and no pile of old news when it comes back on");
  } finally {
    x.web.restore();
  }
});

test("🔗 Pairs: shows the wallet and the cost, sends the known contract once, and only for the owner", async () => {
  const x = await room("");
  try {
    await setMeta(x.db, "admin:id", "500");
    const press = (data: string, from = 500) => handleUpdate(x.d, {callback_query: {id: `${data}${Math.random()}`, from: {id: from}, data, message: {message_id: 9, chat: {id: from, type: "private"}}}});
    await x.say("/trade", 500);
    await press("t:adp");
    assert.match(JSON.stringify(x.calls.at(-1)!.body), /Not enough CORE/);
    assert.doesNotMatch(JSON.stringify(x.calls.at(-1)!.body), /t:adp2/);
    const mine = (await x.wallet(500))!;
    x.s.core.set(mine, parseEther("1"));
    await press("t:adp");
    assert.match(JSON.stringify(x.calls.at(-1)!.body), /Paid by: Wallet 1 .*has 1 CORE.*t:adp2/);
    await x.say("/trade");
    await press("t:adp2", USER);
    assert.equal(x.s.sent.length, 0);
    await press("t:adp2");
    assert.equal(x.s.sent.length, 1);
    const tx = x.s.sent[0];
    assert.equal(tx.from, mine);
    assert.equal(tx.value ?? 0n, 0n);
    assert.equal(getCreate2Address({from: tx.to, salt: tx.data.slice(0, 66), bytecode: `0x${tx.data.slice(66)}`}), getAddress(PAIR_SWAP), "this data makes the contract the bot trades through");
    assert.match(JSON.stringify(x.calls.at(-1)!.body), /pairs are on/);
    x.d.client.getCode = async () => "0x01";
    await press("t:adp2");
    await press("t:adp");
    assert.equal(x.s.sent.length, 1, "never twice");
  } finally {
    x.web.restore();
  }
});
