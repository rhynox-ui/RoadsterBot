import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {decodeFunctionData, encodeAbiParameters, keccak256, pad, parseEther, parseTransaction, recoverTransactionAddress} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import {GROUP_COMMANDS, handleUpdate, RESERVED} from "../src/bot";
import {TOPIC} from "../src/chain";
import {runScan} from "../src/scan";
import {decryptKey, encryptKey} from "../src/trade/crypto";
import {curveTradeAbi, FEE_WALLET, noMarket, PAIR_CURVE, PAIR_SWAP, PAIR_TRADE, pairSwapAbi, place, plainError, quote, quoteInOrder, readResult, ROUTERS, tokenAbi} from "../src/trade/engine";
import {pictureType, safeUrl} from "../src/trade/info";
import {ensureTradeTables, position, setPending, AUTO_TABLES, GONE_TABLES, FOUND_TABLES, FLEET_TABLES, REFER_TABLES, TRADE_TABLES, tradeOn, WALLET_TABLES, type Trade} from "../src/trade/store";
import {cleanAmount, exact, pack, typedAmount, unpack} from "../src/trade/ui";
import {tradeCron} from "../src/trade";
import {poolToken, privateRoute, tokenIn} from "../src/trade/route";
import {TOKEN, CURVE, LINK, USER, ADMIN, GROUP, E18, SECRET, setup, st} from "./core";
import {env, fakeClient, fakeTelegram, memoryD1, mockFetch} from "./helpers";

test("trading tables = migration 0006", () => {
  const strip = (x: string) => x.split("\n").filter((l) => l.trim() && !l.trim().startsWith("--")).join("\n").trim();
  assert.equal(strip(TRADE_TABLES), strip(readFileSync(new URL("../migrations/0006_trade.sql", import.meta.url), "utf8")));
  assert.equal(strip(WALLET_TABLES), strip(readFileSync(new URL("../migrations/0007_wallets.sql", import.meta.url), "utf8")));
  assert.equal(strip(REFER_TABLES), strip(readFileSync(new URL("../migrations/0008_referrals.sql", import.meta.url), "utf8")));
  assert.equal(strip(AUTO_TABLES), strip(readFileSync(new URL("../migrations/0010_auto.sql", import.meta.url), "utf8")));
  assert.equal(strip(GONE_TABLES), strip(readFileSync(new URL("../migrations/0011_gone.sql", import.meta.url), "utf8")));
  assert.equal(strip(FOUND_TABLES), strip(readFileSync(new URL("../migrations/0012_wallet_tokens.sql", import.meta.url), "utf8")));
  assert.equal(strip(FLEET_TABLES), strip(readFileSync(new URL("../migrations/0009_fleet.sql", import.meta.url), "utf8")));
});

test("wallet keys: encrypted, tied to their wallet and secret, never saved in plain", async () => {
  const key = `0x${"ab".repeat(32)}` as const;
  const blob = encryptKey(SECRET, key, "0xAA");
  assert.equal(decryptKey(SECRET, blob, "0xaa"), key);
  assert.ok(!blob.includes("ab".repeat(8)) && blob !== encryptKey(SECRET, key, "0xAA"));
  assert.throws(() => decryptKey("another secret", blob, "0xaa"));
  assert.throws(() => decryptKey(SECRET, blob, "0xbb"));
  assert.throws(() => decryptKey(SECRET, blob.slice(0, -4) + "AAA=", "0xaa"));
});

test("buttons carry the whole trade, fit Telegram's limit, and refuse odd values", () => {
  const b = pack("g", {token: TOKEN, side: "b", amt: "123456.78", slip: 1500, w: 5});
  assert.ok(b.length <= 64);
  assert.deepEqual(unpack(b), {op: "g", s: {token: TOKEN, side: "b", amt: "123456.78", slip: 1500, w: 5}});
  for (const x of [`t:g:${TOKEN.slice(2)}:s:101:500`, `t:g:${TOKEN.slice(2)}:s:1.5:500`, `t:g:${TOKEN.slice(2)}:b:-5:500`, `t:g:${TOKEN.slice(2)}:b:5:9000`, "t:g:zz:b:5:500"]) assert.equal(unpack(x), null, x);
  assert.deepEqual(["1,500.5 CORE", "0", "abc", "1e9", "12345678", "0.000001"].map(cleanAmount), ["1500.5", null, null, null, null, "0.000001"]);
});

test("profit: average cost, sells after the fee, outside tokens give no made-up profit", () => {
  const t = (side: "buy" | "sell", core: bigint, tokens: bigint, fee = 0n) => ({side, token: TOKEN, symbol: "R", decimals: 18, core: String(core), tokens: String(tokens), fee: String(fee)});
  const p = position([t("buy", 100n, 1000n), t("buy", 300n, 1000n), t("sell", 303n, 1000n, 3n)])!;
  assert.deepEqual([p.tokens, p.cost, p.realized, p.spent, p.received], [1000n, 200n, 100n, 400n, 300n]);
  const q = position([t("buy", 100n, 100n), t("sell", 400n, 200n)])!;
  assert.deepEqual([q.tokens, q.cost, q.realized], [0n, 0n, 100n]);
});

test("paste an address → card with logo and buttons; buy and sell 100%: numbers from the chain, 1% fee once", async () => {
  const x = setup();
  try {
    await x.fund("1000");
    await x.say(TOKEN);
    const card = x.calls.filter((c) => c.method === "sendPhoto").at(-1)!;
    assert.match(card.body.caption, /Roadster<\/b> \(ROADSTER\)/);
    assert.match(card.body.caption, /Fee: 1%/);
    assert.ok(card.body.photo instanceof Blob && card.body.photo.size > 500, "a picture even without a logo");
    const kb = card.body.reply_markup;
    assert.deepEqual(JSON.parse(kb).inline_keyboard[1].map((b: any) => b.text), ["100 CORE", "500 CORE"]);
    assert.match(JSON.parse(kb).inline_keyboard[2][0].text, /Custom/);
    assert.match(kb, /100 CORE.*Custom.*15%.*BUY — ROADSTER.*Chart.*Refresh.*PnL.*Menu/s);

    await x.tap(pack("g", st("b", "100")));
    const w = (await x.wallet())!;
    assert.equal(x.s.tokens.get(w), 99n * E18 * 990n);
    assert.equal(x.s.core.get(FEE_WALLET), E18, "1% of 100");
    assert.equal(x.s.core.get(w), 900n * E18);
    let t = (await x.trades())[0];
    assert.deepEqual([t.status, t.core, t.tokens, t.fee, t.fee_state], ["done", String(100n * E18), String(99n * E18 * 990n), String(E18), "sent"]);
    assert.ok(x.texts().some((v) => /Bought 98,010 ROADSTER/.test(v)));
    assert.ok(!x.texts().some((v) => /Bot fee/.test(v)), "the result has no fee line");
    const again = x.calls.filter((c) => c.method === "editMessageCaption").at(-1)!;
    assert.match(again.body.caption, /Amount: Not selected[\s\S]*PnL: -/, "amount is cleared after a trade");

    await x.tap(pack("g", st("s", "100")));
    assert.equal(x.s.tokens.get(w), 0n);
    const approve = decodeFunctionData({abi: tokenAbi, data: x.s.sent[2].data});
    assert.equal(approve.args![1], 99n * E18 * 990n, "approves only this amount");
    t = (await x.trades())[1];
    const got = (99n * E18 * 990n * 99n) / 100_000n;
    assert.deepEqual([t.core, t.fee], [String(got), String(got / 100n)]);
    assert.equal(x.s.core.get(FEE_WALLET), E18 + got / 100n);

    // Run the every-minute job again and again: nothing more is sent.
    const sent = x.s.sent.length;
    for (let i = 0; i < 3; i++) await tradeCron(x.d);
    assert.equal(x.s.sent.length, sent);
  } finally {
    x.web.restore();
  }
});

test("a tap delivered twice, two taps at once, and no amount: at most one trade", async () => {
  const x = setup();
  try {
    await x.fund("1000");
    const buy = pack("g", st("b", "100"));
    await x.tap(buy, {id: "same"});
    await x.tap(buy, {id: "same"});
    const buys = () => x.s.sent.filter((t) => t.to.toLowerCase() === CURVE).length;
    assert.equal(buys(), 1);
    await Promise.all([x.tap(buy, {id: "a"}), x.tap(buy, {id: "b"})]);
    assert.equal(buys(), 2);
    assert.ok(x.texts().some((t) => /already going through/.test(t)));
    await x.tap(pack("g", st("b", "")));
    assert.equal(buys(), 2);
  } finally {
    x.web.restore();
  }
});

test("cut off after sending: the every-minute job finishes it once, with the fee once", async () => {
  const x = setup({hold: true});
  try {
    await x.fund("1000");
    const real = Date.now;
    const run = x.tap(pack("g", st("b", "100")));
    // Jump past the wait for the receipt.
    let skew = 0;
    Date.now = () => real() + skew;
    await new Promise((r) => setTimeout(r, 50));
    skew = 25_000;
    await run;
    Date.now = real;
    assert.equal((await x.trades())[0].status, "sent");
    assert.equal(x.s.core.get(FEE_WALLET), undefined);
    await x.tap(pack("g", st("b", "100")));
    assert.ok(x.texts().some((t) => /still confirming/.test(t)), "no second trade meanwhile");
    x.s.hold = false;
    await Promise.all([tradeCron(x.d), tradeCron(x.d)]);
    await tradeCron(x.d);
    assert.equal((await x.trades())[0].status, "done");
    assert.equal(x.s.core.get(FEE_WALLET), E18);
    assert.equal(x.texts().filter((t) => /Bought/.test(t)).length, 1);
  } finally {
    x.web.restore();
  }
});

test("refused or too big trades: a clear message, no fee, no position", async () => {
  const x = setup({revert: true});
  try {
    await x.fund("1000");
    await x.tap(pack("g", st("b", "100")));
    assert.equal((await x.trades())[0].status, "failed");
    assert.ok(x.texts().some((t) => /Buy didn't go through/.test(t)));
    assert.equal(x.s.core.get(FEE_WALLET), undefined);
    await x.tap(pack("g", st("b", "1000")));
    assert.ok(x.texts().some((t) => /Not enough CORE/.test(t)));
    await x.tap(pack("g", st("s", "50")));
    assert.equal(x.s.sent.length, 3, "three tries for the first one, none for the others");
  } finally {
    x.web.restore();
  }
  const y = setup({maxBuy: 1000n * E18});
  try {
    await y.fund("1000");
    await y.tap(pack("g", st("b", "100")));
    assert.ok(y.texts().some((t) => /more than memeko allows/.test(t)));
    assert.equal(y.s.sent.length, 0);
  } finally {
    y.web.restore();
  }
  assert.match(plainError({details: "execution reverted: INSUFFICIENT_OUTPUT_AMOUNT"}), /slippage/);
  assert.match(plainError(new Error("secret internal text 0xkey")), /didn't answer/);
});

test("withdraw asks for the address, the amount and a yes; bad addresses are refused", async () => {
  const x = setup();
  const to = "0x1234567890123456789012345678901234567890";
  try {
    await x.fund("100");
    await x.tap("t:wd");
    assert.match(x.texts().at(-1)!, /Step 1 of 3[\s\S]*What do you want to send/);
    await x.tap("t:wc:core:1");
    assert.match(x.texts().at(-1)!, /Step 2 of 3[\s\S]*How much/);
    await x.say("40");
    assert.match(x.texts().at(-1)!, /Step 3 of 3[\s\S]*Amount: 40 CORE[\s\S]*Where should it go/);
    for (const bad of ["hello", (await x.wallet())!, `0x${"0".repeat(40)}`, TOKEN]) await x.say(bad);
    assert.equal(x.s.sent.length, 0);
    await x.say(to);
    assert.match(x.texts().at(-1)!, /Send 40 CORE\?[\s\S]*Last step/);
    assert.equal(x.s.sent.length, 0, "not before the yes");
    await x.yes();
    assert.equal(x.s.core.get(to), 40n * E18);
    await x.yes();
    assert.equal(x.s.core.get(to), 40n * E18, "the same yes works once");
    assert.equal(x.s.core.get(FEE_WALLET), undefined, "no fee on withdrawals");
  } finally {
    x.web.restore();
  }
});

test("only the owner, only in private: group taps and other people's buttons do nothing", async () => {
  const x = setup();
  try {
    await x.fund("1000");
    await x.tap(pack("g", st("b", "100")), {message: {message_id: 5, chat: {id: Number(GROUP), type: "supergroup"}}});
    await x.tap("t:key2", {message: {message_id: 5, chat: {id: Number(GROUP), type: "supergroup"}}});
    await x.tap("t:key2", {from: {id: 99}});
    assert.equal(x.s.sent.length, 0);
    assert.ok(!x.texts().some((t) => /private key/.test(t)));
    await x.tap("t:key2");
    const m = x.calls.find((c) => /Your private key/.test(c.body.text ?? ""))!;
    assert.equal(m.body.chat_id, String(USER));
    const key = /<code>(0x[0-9a-f]{64})/.exec(m.body.text)![1] as `0x${string}`;
    assert.equal(privateKeyToAccount(key).address.toLowerCase(), await x.wallet());
    assert.ok(await x.db.prepare("SELECT 1 AS n FROM cleanup WHERE chat_id = ?").bind(String(USER)).first(), "deletes itself");
    const saved = JSON.stringify([(await x.db.prepare("SELECT * FROM trade_users").all()).results, (await x.db.prepare("SELECT * FROM meta").all()).results]);
    assert.ok(!saved.includes(key.slice(2)));
  } finally {
    x.web.restore();
  }
});

test("a changed WALLET_SECRET never makes new wallets over old ones", async () => {
  const x = setup();
  try {
    await x.say("/trade");
    const first = await x.wallet();
    x.d.env = {...x.d.env, WALLET_SECRET: "some other long secret text 1234567890 abc"};
    await x.say("/trade", 43);
    assert.equal(await x.wallet(43), undefined);
    assert.ok(x.texts().some((t) => /Trading is paused/.test(t)));
    assert.equal(await x.wallet(), first);
  } finally {
    x.web.restore();
  }
});

/* ---------- nothing else in the bot changes ---------- */

const chatRow = (db: D1Database) => db.prepare("INSERT INTO chats (chat_id, title, type, updated_at) VALUES (?, 'Roadster', 'supergroup', 0)").bind(GROUP).run().catch(() => undefined);

test("without WALLET_SECRET the bot is as before: no trade button, no wallet, address goes to buy alerts", async () => {
  const x = setup({off: true});
  try {
    assert.equal(tradeOn(x.d.env), false);
    await x.say("/start");
    assert.ok(!JSON.stringify(x.calls).includes("t:menu"));
    await x.say("/trade");
    assert.match(x.texts().at(-1)!, /isn't switched on yet/);
    await x.tap("t:menu");
    await tradeCron(x.d);
    assert.equal(await x.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'trade_users'").first<{n: number}>().then((r) => r!.n), 0);
    await x.say(`/start g${GROUP}`, ADMIN);
    await x.say(TOKEN, ADMIN);
    assert.ok(await x.db.prepare("SELECT 1 AS n FROM watches WHERE chat_id = ? AND token = ?").bind(GROUP, TOKEN).first());
  } finally {
    x.web.restore();
  }
});

test("group setup and trading don't mix: the address asked for goes to alerts, later ones to trading, newest question wins", async () => {
  const x = setup();
  try {
    await chatRow(x.db);
    await x.tap("t:buy", {from: {id: ADMIN}, message: {message_id: 9, chat: {id: ADMIN, type: "private"}}});
    await x.say(`/start g${GROUP}`, ADMIN); // group setup came last, so it gets the address
    await x.say(TOKEN, ADMIN);
    const watch = () => x.db.prepare("SELECT COUNT(*) AS n FROM watches").first<{n: number}>().then((r) => r!.n);
    assert.equal(await watch(), 1);
    assert.ok(!x.calls.some((c) => c.method === "sendPhoto"));
    // The question is answered, so the next address is for trading and never slips into the group.
    await x.db.prepare("DELETE FROM watches").run();
    await x.say(TOKEN, ADMIN);
    assert.equal(await watch(), 0);
    assert.equal(x.calls.at(-1)!.method, "sendPhoto");
    await x.say(`/start g${GROUP}`, ADMIN);
    await x.say(LINK, ADMIN); // group setup takes links too
    assert.equal(await watch(), 1);
    // A number typed for an alert setting still reaches that setting.
    const w = await x.db.prepare("SELECT id FROM watches").first<{id: number}>();
    await x.tap(`w:${w!.id}:minbuy`, {from: {id: ADMIN}, message: {message_id: 9, chat: {id: ADMIN, type: "private"}}});
    await x.say("25", ADMIN);
    assert.equal((await x.db.prepare("SELECT min_usd FROM watches").first<{min_usd: number}>())!.min_usd, 25);
  } finally {
    x.web.restore();
  }
});

test("/start opens trading first; setup links behind /start still work; the menu starts with /start, then trading", async () => {
  const x = setup();
  try {
    await chatRow(x.db);
    await x.say("/start");
    assert.match(x.texts().at(-1)!, /Roadster Trade/);
    assert.match(JSON.stringify(x.calls.at(-1)!.body), /Buy.*Positions.*Wallet.*Settings.*Withdraw.*Export key.*Group bot.*Help/);
    // Every button of the menu leads somewhere, and the group side has a way back.
    for (const [b, want] of [["t:buy", /token address/], ["t:pos", /Your positions/], ["t:wal", /Your trading wallet/], ["t:set", /Slippage: <b>5%/], ["t:sl:1000", /Slippage: <b>10%/], ["t:wd", /What do you want to send/], ["t:key", /Show your private key/], ["t:help", /How to trade/], ["t:menu", /Roadster Trade/]] as const) {
      await x.tap(b);
      assert.match(x.texts().filter(Boolean).at(-1)!, want, b);
    }
    await x.tap("t:alerts");
    assert.match(JSON.stringify(x.calls.at(-2)!.body), /Roadster Buy Bot.*Trading menu/);
    assert.match(JSON.stringify(x.calls.at(-1)!.body), /Select a group/);
    await x.say("/help");
    assert.match(JSON.stringify(x.calls.at(-1)!.body), /How to trade.*h:menu/);
    await x.say(`/start g${GROUP}`, ADMIN);
    assert.doesNotMatch(x.texts().at(-1)!, /Roadster Trade/);
    await tradeCron(x.d);
    const menu = x.calls.find((c) => c.method === "setMyCommands")!.body;
    assert.deepEqual(menu.commands.slice(0, 6).map((c: any) => c.command), ["start", "trade", "positions", "wallet", "withdraw", "distribute"]);
    assert.equal(menu.scope.type, "all_private_chats");
    const status = () => x.db.prepare("SELECT value FROM meta WHERE key = 'trade:status'").first<{value: string}>().then((r) => r!.value);
    assert.equal(await status(), "on");
    x.d.env = {...x.d.env, WALLET_SECRET: "short"};
    await tradeCron(x.d);
    assert.match(await status(), /shorter than 32/);
  } finally {
    x.web.restore();
  }
});

test("in groups nothing changes: /buy, /wallet and pasted addresses never open trading", async () => {
  const x = setup();
  try {
    for (const text of ["/buy", "/wallet", "/trade", TOKEN]) await handleUpdate(x.d, {message: {message_id: 3, chat: {id: Number(GROUP), type: "supergroup", title: "Roadster"}, from: {id: USER}, text}});
    assert.equal(await x.wallet().catch(() => undefined), undefined);
    assert.ok(!JSON.stringify(x.calls).includes("Roadster Trade"));
  } finally {
    x.web.restore();
  }
});

test("trading broken in every way: buy alerts, raids and the rest of the minute job still run", async () => {
  const x = setup();
  try {
    await ensureTradeTables(x.db);
    // The trade tables are gone and any trade query throws.
    await x.db.exec("DROP TABLE trades");
    await x.db.exec("DROP TABLE trade_users");
    let polls = 0;
    x.d.client.getBlockNumber = async () => (polls++, 1000n);
    await runScan(x.d, 120, 40);
    assert.ok(polls >= 2, "the scan went on");
    const lock = await x.db.prepare("SELECT value FROM meta WHERE key = 'lock:scan'").first<{value: string}>();
    assert.equal(lock!.value, "0", "and let the next minute start");
    await x.say("/trade");
    assert.ok(x.texts().some((t) => t.startsWith("❌")), "trading says so");
    await x.say("/start");
    assert.match(JSON.stringify(x.calls.at(-1)!.body), /Select a group/, "/start still opens the group side");
    await x.say("/help");
    assert.ok(x.texts().at(-1)!.length > 50);
  } finally {
    x.web.restore();
  }
});

test("best price over all exchanges, with the token's tax taken off", async () => {
  const out: Record<string, bigint> = {[ROUTERS[1].address]: 900n, [ROUTERS[4].address]: 1000n};
  const client = {
    readContract: async () => [1n, 1n, 0n, 0n, 0n, 1n, 0n, 300, 500, 100, 0, 0, true, TOKEN, TOKEN, 0n],
    multicall: async ({contracts}: any) => contracts.map((c: any) => (out[c.address] && c.args[1].length === 2 ? {status: "success", result: [c.args[0], out[c.address]]} : {status: "failure"})),
  } as any;
  const e = {CURVE} as any;
  const b = (await quote({env: e, client}, "buy", TOKEN, 5n))!;
  assert.deepEqual([b.name, b.out, b.tax, b.path.at(-1)], ["OpenEx", 970n, 300, TOKEN]);
  const s = (await quote({env: e, client}, "sell", TOKEN, 5n))!;
  assert.deepEqual([s.out, s.tax, s.path[0]], [950n, 500, TOKEN]);
  assert.equal(ROUTERS.filter((r) => r.name === "ArcherSwap").length, 2);
});

test("logos: a real one is used and kept, a bad file or a refusal gives the made one", async () => {
  assert.equal(pictureType(new TextEncoder().encode("RIFF1234WEBPVP8 ")), "webp");
  assert.equal(pictureType(new TextEncoder().encode("<svg onload=1>")), null);
  assert.deepEqual([safeUrl("javascript:alert(1)"), safeUrl("http://a.b"), safeUrl("https://a.b/c")], [null, null, "https://a.b/c"]);
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, ...new Array(20).fill(1)]);
  for (const refuse of [false, true]) {
    const x = setup({fail: (m, b) => (refuse && m === "sendPhoto" && b.photo instanceof File && b.photo.size === png.length ? {ok: false, error_code: 400, description: "IMAGE_PROCESS_FAILED"} : null)});
    const orig = globalThis.fetch;
    globalThis.fetch = (async (u: string) => {
      if (String(u).includes("core-api.memeko.fun")) return Response.json({address: TOKEN, imageUrl: "https://img.example/x.png", twitterUrl: "https://x.com/Roadcoredao", market: {priceUsd: 0.001, marketCapUsd: 1000, bondingProgress: 6.8, holderCount: 21}});
      if (String(u) === "https://img.example/x.png") return new Response(png);
      return new Response("{}", {status: 404});
    }) as typeof fetch;
    try {
      await x.say(TOKEN);
      const p = x.calls.filter((c) => c.method === "sendPhoto").at(-1)!;
      assert.equal(p.body.photo.size === png.length, !refuse);
      assert.match(p.body.caption, /6\.8% to graduation[\s\S]*Holders: 21[\s\S]*x\.com\/Roadcoredao/);
      await x.say(TOKEN);
      assert.match(String(x.calls.filter((c) => c.method === "sendPhoto").at(-1)!.body.photo), /^photo\d+$/, "second time from Telegram itself");
    } finally {
      globalThis.fetch = orig;
      x.web.restore();
    }
  }
});

test("typing an amount after ✏️ opens the card with it; a command in between forgets the question", async () => {
  const x = setup();
  try {
    await x.fund("1000");
    await x.tap(pack("x", st("b", "")));
    await x.say("250.5");
    assert.match(x.calls.filter((c) => c.method === "sendPhoto").at(-1)!.body.reply_markup, new RegExp(pack("g", st("b", "250.5"))));
    await setPending(x.db, USER, {t: "ca"});
    await x.say("/help");
    const n = x.calls.length;
    await x.say("hello");
    assert.ok(!x.calls.slice(n).some((c) => /token address\. It starts/.test(c.body.text ?? "")));
  } finally {
    x.web.restore();
  }
});

/* ---------- who answers what ---------- */

test("a token is found in an address, any link to it, and text around it; never in a transaction or between two tokens", () => {
  for (const t of [TOKEN, LINK, `look at ${LINK} now`, `https://scan.coredao.org/token/${TOKEN}?a=1`, `CA: ${TOKEN.toUpperCase().replace("0X", "0x")}`]) assert.equal(tokenIn(t)?.address, TOKEN, t);
  assert.deepEqual(tokenIn(`https://www.geckoterminal.com/core/pools/${TOKEN}`), {address: TOKEN, pool: true});
  for (const t of [`0x${"ab".repeat(32)}`, `${TOKEN} ${CURVE}`, "hello", ""]) assert.equal(tokenIn(t), null, t);
});

test("the rule table: every message has exactly one owner, whatever was open before", () => {
  const go = (text: string, o: {step?: string; pending?: any} = {}) => {
    const c = /^\/(\w+)\s*(.*)$/.exec(text);
    const r = privateRoute({cmd: c?.[1] ?? null, args: c?.[2].split(" ").filter(Boolean) ?? [], text, step: o.step ?? null, pending: o.pending ?? null, groupCommands: RESERVED});
    return r.to === "screen" ? r.cmd : r.to;
  };
  // Commands mean the same whatever question was open.
  const open = [{}, {step: "ca"}, {step: "minbuy"}, {step: "buttons"}, {step: "media"}, {pending: {t: "ca"}}, {pending: {t: "amount", state: ""}}, {pending: {t: "to"}}, {pending: {t: "wok", to: "", amount: ""}}];
  for (const o of open) {
    for (const [t, want] of [["/start", "home"], [`/start b_${TOKEN}`, "token"], [`/start g${GROUP}`, "group"], ["/start v123", "group"], ["/trade", "trade"], [`/buy ${LINK}`, "token"], ["/trade $ROADSTER", "token"], ["/wallet", "wallet"], ["/positions", "positions"], ["/withdraw", "withdraw"], ["/distribute", "distribute"], ["/help", "help"], ["/add", "group"], ["/settings", "group"], ["/leaderboard", "group"], ["/minbuy 50", "grouponly"], ["/raid x", "grouponly"], ["/ban", "grouponly"], ["/website", "unknown"]] as const) assert.equal(go(t, o), want, `${t} ${JSON.stringify(o)}`);
  }
  // No question open: tokens go to trading, the rest gets the hint.
  for (const [t, want] of [[TOKEN, "token"], [LINK, "token"], ["$ROADSTER", "token"], ["hello", "unknown"], ["", "unknown"], ["https://x.com/a/status/1", "unknown"]] as const) assert.equal(go(t), want, t);
  // Group setup is waiting.
  for (const [t, step, want] of [[TOKEN, "ca", "group"], [LINK, "ca", "group"], ["$ROADSTER", "ca", "group"], ["50", "minbuy", "group"], [LINK, "minbuy", "token"], [`Buy - ${LINK}`, "buttons", "group"], ["", "media", "group"], [TOKEN, "media", "token"]] as const) assert.equal(go(t, {step}), want, `${t} ${step}`);
  // Trading is waiting. An address for a withdrawal is where to send, never a new token.
  for (const [t, p, want] of [["250", "amount", "answer"], [LINK, "amount", "token"], ["3", "slippage", "answer"], [LINK, "ca", "token"], ["ROADSTER", "ca", "answer"], [CURVE, "to", "answer"], [CURVE, "wamount", "answer"]] as const) assert.equal(go(t, {pending: {t: p}}), want, `${t} ${p}`);
  // Every command shown in the group menu has an owner in private too.
  for (const c of GROUP_COMMANDS) assert.notEqual(go(`/${c.command}`), "unknown", c.command);
});

test("real chat: link → card, $TICKER → card, group commands say where they work, and nothing says 'Pick the group'", async () => {
  const x = setup();
  try {
    await x.say(LINK);
    assert.equal(x.calls.at(-1)!.method, "sendPhoto");
    await x.db.prepare("UPDATE tokens SET memeko = 1 WHERE address = ?").bind(TOKEN).run();
    await x.say("$roadster");
    assert.equal(x.calls.at(-1)!.method, "sendPhoto");
    await x.tap("t:buy");
    await x.say("ROADSTER");
    assert.equal(x.calls.at(-1)!.method, "sendPhoto");
    await x.say("$NOPE");
    assert.match(x.texts().at(-1)!, /No memeko token/);
    await x.say("/minbuy 50");
    assert.match(x.texts().at(-1)!, /works in your group/);
    await x.say("gm");
    assert.match(x.texts().at(-1)!, /To trade, send me/);
    assert.ok(!x.texts().some((t) => /Pick the group/.test(t)));
  } finally {
    x.web.restore();
  }
});

test("a question left open on one side never catches an answer meant for the other", async () => {
  const x = setup();
  const as = {from: {id: ADMIN}, message: {message_id: 9, chat: {id: ADMIN, type: "private"}}};
  try {
    await chatRow(x.db);
    const watches = () => x.db.prepare("SELECT COUNT(*) AS n FROM watches").first<{n: number}>().then((r) => r!.n);
    // Group setup asked for a token, then the person went trading.
    await x.say(`/start g${GROUP}`, ADMIN);
    await x.tap("t:menu", as);
    await x.say(TOKEN, ADMIN);
    assert.equal(await watches(), 0);
    assert.equal(x.calls.at(-1)!.method, "sendPhoto");
    // An amount was asked on one card, then another card was used: the number doesn't change the old one.
    await x.tap(pack("x", st("b", "")), as);
    await x.tap(pack("r", st("b", "")), as);
    await x.say("250", ADMIN);
    assert.match(x.texts().at(-1)!, /To trade, send me/);
    // Withdraw was open, then /add: the pasted address is not a withdrawal any more.
    await x.tap("t:wd", as);
    await x.say("/add", ADMIN);
    await x.say("0x1234567890123456789012345678901234567890", ADMIN);
    assert.ok(!x.texts().slice(-1)[0].includes("You can send up to"));
    assert.equal(x.s.sent.length, 0);
  } finally {
    x.web.restore();
  }
});

test("a pool link opens the token in it", async () => {
  const x = setup();
  const pool = "0x00000000000000000000000000000000000000aa";
  const read = x.d.client.readContract;
  x.d.client.readContract = async (q: any) => (q.functionName === "token0" ? "0x40375C92d9FAf44d2f9db9Bd9ba41a3317a2404f" : q.functionName === "token1" ? TOKEN : read(q));
  try {
    await x.say(`https://www.geckoterminal.com/core/pools/${pool}`);
    assert.match(String(x.calls.at(-1)!.body.caption), new RegExp(TOKEN));
  } finally {
    x.web.restore();
  }
});

/* ---------- more than one wallet ---------- */

const listed = async (x: ReturnType<typeof setup>) => (await x.db.prepare("SELECT n, address FROM trade_wallets ORDER BY n").all<{n: number; address: string}>()).results.map((r) => r.address.toLowerCase());
const keyIn = (x: ReturnType<typeof setup>) => /<code>(0x[0-9a-f]{64})/.exec(x.texts().filter((t) => /Your private key/.test(t)).at(-1)!)![1] as `0x${string}`;

test("people from before keep their wallet, trades and old buttons: all of it is wallet 1", async () => {
  const x = setup();
  try {
    // The tables as they are live today, with a wallet and a finished trade in them.
    await x.db.exec(TRADE_TABLES.replace(/\s*\n\s*/g, " "));
    const key = `0x${"cd".repeat(32)}` as const;
    const old = privateKeyToAccount(key).address;
    await x.db.prepare("INSERT INTO trade_users (user_id, address, enc, slippage, created_at) VALUES (?, ?, ?, 1000, 1)").bind(String(USER), old, encryptKey(SECRET, key, old)).run();
    await x.db.prepare("INSERT INTO trades (req, user_id, side, token, symbol, status, core, tokens, created_at) VALUES ('old', ?, 'buy', ?, 'ROADSTER', 'done', ?, ?, 1)").bind(String(USER), TOKEN, String(100n * E18), String(98010n * E18)).run();
    const row = JSON.stringify(await x.db.prepare("SELECT * FROM trade_users").first());
    x.s.core.set(old.toLowerCase(), 500n * E18);
    x.s.tokens.set(old.toLowerCase(), 98010n * E18);
    await x.say("/positions");
    assert.match(x.texts().at(-1)!, /ROADSTER<\/b>: 98,010/);
    await x.tap("t:wn:2");
    await x.tap("t:wu:2");
    assert.equal((await x.trades())[0].w, 1);
    // A buy button from before the update has no wallet number.
    await x.tap(`t:g:${TOKEN.slice(2)}:b:100:500`);
    assert.equal(x.s.sent[0].from, old.toLowerCase());
    assert.equal(JSON.stringify(await x.db.prepare("SELECT * FROM trade_users").first()), row, "the old row is untouched");
    await x.tap("t:key2:1");
    assert.equal(keyIn(x), key);
  } finally {
    x.web.restore();
  }
});

test("new wallets: up to 20, a tap that comes twice makes one, each with its own encrypted key", async () => {
  const x = setup();
  try {
    await x.say("/wallet");
    assert.match(JSON.stringify(x.calls.at(-1)!.body.reply_markup), /New wallet.*t:wn:2/);
    await Promise.all([x.tap("t:wn:2"), x.tap("t:wn:2")]);
    await x.tap("t:wn:2");
    assert.equal((await listed(x)).length, 1);
    await x.tap("t:wn:4");
    assert.equal((await listed(x)).length, 1, "no gaps");
    for (let n = 3; n <= 21; n++) await x.tap(`t:wn:${n}`);
    const ws = await listed(x);
    assert.equal(ws.length, 19);
    const all = [(await x.wallet())!, ...ws];
    assert.equal(new Set(all).size, 20);
    const last = x.calls.filter((c) => c.body.text && /trading wallets/.test(c.body.text)).at(-1)!;
    assert.ok(!/New wallet/.test(JSON.stringify(last.body.reply_markup)), "no button at the limit");
    assert.match(last.body.text, /You trade with <b>Wallet 1/, "a new wallet is not picked by itself");
    const saved = JSON.stringify((await x.db.prepare("SELECT * FROM trade_wallets").all()).results);
    for (const n of [1, 2, 9, 10, 20]) {
      await x.tap(`t:key2:${n}`);
      assert.equal(privateKeyToAccount(keyIn(x)).address.toLowerCase(), all[n - 1]);
      assert.ok(!saved.includes(keyIn(x).slice(2)));
    }
    // Another person sees only their own.
    await x.say("/wallet", 43);
    assert.equal((await x.db.prepare("SELECT COUNT(*) AS n FROM trade_wallets WHERE user_id = '43'").first<{n: number}>())!.n, 0);
    // A changed secret makes no new wallets.
    await x.say("/trade", 44);
    x.d.env = {...x.d.env, WALLET_SECRET: "some other long secret text 1234567890 abc"};
    await handleUpdate(x.d, {callback_query: {id: "z", from: {id: 44}, data: "t:wn:2", message: {message_id: 9, chat: {id: 44, type: "private"}}}});
    assert.equal((await x.db.prepare("SELECT COUNT(*) AS n FROM trade_wallets WHERE user_id = '44'").first<{n: number}>())!.n, 0);
  } finally {
    x.web.restore();
  }
});

test("a card trades with its own wallet, also after switching; fee, profit and positions stay with that wallet", async () => {
  const x = setup();
  try {
    await x.fund("1000");
    await x.tap("t:wn:2");
    const one = (await x.wallet())!;
    const [two] = await listed(x);
    x.s.core.set(two, 300n * E18);
    await x.tap("t:wu:2");
    // An open card of wallet 1.
    await x.tap(pack("g", st("b", "100")));
    assert.deepEqual(x.s.sent.map((t) => t.from), [one, one], "trade and fee from wallet 1");
    assert.equal(x.s.core.get(two), 300n * E18);
    // A card opened now is wallet 2's.
    await x.say(TOKEN);
    const card = x.calls.filter((c) => c.method === "sendPhoto").at(-1)!;
    assert.match(card.body.caption, /👛 Wallet 2: 300 CORE/);
    assert.ok(!/PnL/.test(card.body.caption), "wallet 1's profit isn't shown here");
    assert.match(card.body.reply_markup, /✓ 👛 2/);
    for (const row of JSON.parse(card.body.reply_markup).inline_keyboard) for (const b of row) if (b.callback_data) assert.ok(b.callback_data.length <= 64 && (!/^t:[a-z]:/.test(b.callback_data) || b.text === "👛 1" || b.text.startsWith("🚗") || b.callback_data.endsWith(":2")), b.text);
    await x.tap(pack("g", st("b", "50", 500, 2)));
    assert.deepEqual(x.s.sent.slice(2).map((t) => t.from), [two, two]);
    assert.equal(x.s.core.get(two), 250n * E18);
    assert.deepEqual((await x.trades()).map((t) => [t.w, t.status, t.fee_state]), [[1, "done", "sent"], [2, "done", "sent"]]);
    await x.tap("t:pos");
    assert.match(x.texts().at(-1)!, /positions<\/b> · Wallet 2[\s\S]*49,005/);
    // The wallet buttons on the card switch it.
    await x.tap(pack("w", st("b", "", 500, 1)));
    assert.match(x.calls.filter((c) => c.method === "editMessageCaption").at(-1)!.body.caption, /👛 Wallet 1: 900 CORE/);
    await x.tap("t:pos");
    assert.match(x.texts().at(-1)!, /Wallet 1[\s\S]*98,010/);
    // A wallet that isn't there: nothing is sent.
    const n = x.s.sent.length;
    await x.tap(pack("g", st("b", "10", 500, 4)));
    await x.tap("t:wu:4");
    assert.equal(x.s.sent.length, n);
  } finally {
    x.web.restore();
  }
});

test("a trade cut off in wallet 2 is finished with wallet 2's numbers and fee, also after switching", async () => {
  const x = setup({hold: true});
  const real = Date.now;
  try {
    await x.fund("1000");
    await x.tap("t:wn:2");
    const [two] = await listed(x);
    x.s.core.set(two, 200n * E18);
    let skew = 0;
    Date.now = () => real() + skew;
    const run = x.tap(pack("g", st("b", "100", 500, 2)));
    await new Promise((r) => setTimeout(r, 50));
    skew = 25_000;
    await run;
    Date.now = real;
    assert.equal((await x.trades())[0].status, "sent");
    x.s.hold = false;
    await tradeCron(x.d);
    await tradeCron(x.d);
    const [t] = await x.trades();
    assert.deepEqual([t.status, t.w, t.tokens], ["done", 2, String(98010n * E18)]);
    assert.deepEqual(x.s.sent.map((s) => s.from), [two, two]);
    assert.equal(x.s.core.get((await x.wallet())!), 1000n * E18);
  } finally {
    Date.now = real;
    x.web.restore();
  }
});

test("withdraw leaves the wallet it was asked for, also when another is picked meanwhile; own wallets in one tap", async () => {
  const x = setup();
  const to = "0x1234567890123456789012345678901234567890";
  try {
    await x.fund("100");
    await x.tap("t:wn:2");
    const one = (await x.wallet())!;
    const [two] = await listed(x);
    await x.tap("t:wd");
    await x.tap("t:wc:core:1");
    assert.match(x.texts().at(-1)!, /From: Wallet 1/);
    await x.say("40");
    await x.tap("t:to:2");
    assert.match(x.texts().at(-1)!, /From: <b>Wallet 1/);
    await x.yes();
    assert.equal(x.s.core.get(two), 40n * E18);
    await x.tap("t:wu:2");
    await x.tap("t:wd");
    await x.tap("t:wc:core:2");
    await x.say("10");
    await x.db.prepare("INSERT OR REPLACE INTO trade_active (user_id, n) VALUES (?, 1)").bind(String(USER)).run();
    await x.say(to);
    await x.yes();
    assert.equal(x.s.sent.at(-1).from, two);
    assert.equal(x.s.core.get(to), 10n * E18);
    assert.equal(x.s.core.get(one), 60n * E18);
    // To itself: refused.
    await x.tap("t:wc:core:1");
    await x.tap("t:wa:50");
    await x.tap("t:to:1");
    assert.match(x.texts().at(-1)!, /can't be sent to that address/);
  } finally {
    x.web.restore();
  }
});

/* ---------- refer & earn ---------- */

const FRIEND = 7700112233;
/** FRIEND shares their link; returns its code and their wallet. */
async function friend(x: ReturnType<typeof setup>, id = FRIEND) {
  await x.say("/referral", id);
  const code = /start=r_([0-9a-f]{10})</.exec(x.texts().at(-1)!)![1];
  return {code, wallet: (await x.wallet(id))!};
}

test("referral: 20% of the fee goes straight to the friend's wallet on every buy and sell; the trader pays no more", async () => {
  const x = setup();
  try {
    const f = await friend(x);
    assert.ok(!x.texts().at(-1)!.includes(String(FRIEND)), "the link doesn't show a Telegram id");
    await x.say(`/start r_${f.code}`);
    assert.ok(x.texts().some((t) => /joined with a friend's link/.test(t)));
    assert.match(x.texts().at(-1)!, /Roadster Trade/, "the normal menu follows");
    await x.fund("1000");
    await x.tap(pack("g", st("b", "100")));
    const w = (await x.wallet())!;
    assert.equal(x.s.core.get(w), 900n * E18);
    assert.equal(x.s.core.get(FEE_WALLET), (E18 * 80n) / 100n);
    assert.equal(x.s.core.get(f.wallet), (E18 * 20n) / 100n);
    await x.tap(pack("g", st("s", "100")));
    const fee = (99n * E18 * 990n * 99n) / 100_000n / 100n;
    const share = (fee * 20n) / 100n;
    assert.equal(x.s.core.get(f.wallet), E18 / 5n + share);
    assert.equal(x.s.core.get(FEE_WALLET), (E18 * 80n) / 100n + fee - share);
    assert.deepEqual((await x.trades()).map((t) => [t.ref_by, t.ref_state]), [[String(FRIEND), "paid"], [String(FRIEND), "paid"]]);
    // One message for both, then quiet; nothing is sent again.
    const sent = x.s.sent.length;
    for (let i = 0; i < 3; i++) await tradeCron(x.d);
    assert.equal(x.s.sent.length, sent);
    const told = x.calls.filter((c) => /You earned/.test(c.body.text ?? ""));
    assert.equal(told.length, 1);
    assert.equal(told[0].body.chat_id, String(FRIEND));
    assert.match(told[0].body.text, /from 2 trades/);
    await x.say("/referral", FRIEND);
    assert.match(x.texts().at(-1)!, /Joined: <b>1<\/b> • Trading: <b>1<\/b>[\s\S]*Earned: <b>0\.39/);
  } finally {
    x.web.restore();
  }
});

test("referral: only the first link, only before the first trade, never yourself or each other, no made-up codes", async () => {
  const x = setup();
  try {
    const a = await friend(x);
    const b = await friend(x, 78);
    const by = async (id: number) => (await x.db.prepare("SELECT ref_by FROM trade_refs WHERE user_id = ?").bind(String(id)).first<{ref_by: string}>())?.ref_by ?? "";
    await x.say(`/start r_${a.code}`, FRIEND);
    assert.equal(await by(FRIEND), "", "not your own");
    await x.say("/start r_0000000000");
    assert.equal(await by(USER), "");
    await x.say(`/start r_${a.code}`);
    await x.say(`/start r_${b.code}`);
    assert.equal(await by(USER), String(FRIEND), "the first one counts");
    await x.say(`/start r_${a.code}`, 78);
    await x.say(`/start r_${b.code}`, FRIEND);
    assert.equal(await by(FRIEND), "", "not each other");
    await x.db.prepare("INSERT INTO trades (req, user_id, side, status, created_at) VALUES ('t', '90', 'buy', 'done', 1)").run();
    await x.say(`/start r_${a.code}`, 90);
    assert.equal(await by(90), "", "already traded here");
    // Without a friend the whole fee stays with the project.
    await x.say("/trade", 91);
    assert.equal(await by(91), "");
  } finally {
    x.web.restore();
  }
});

test("referral: a share the network lost or was slow with is made again with the same number, never paid twice", async () => {
  const x = setup();
  const real = Date.now;
  let skew = 0;
  try {
    const f = await friend(x);
    await x.say(`/start r_${f.code}`);
    await x.fund("1000");
    const send = x.d.client.sendRawTransaction;
    let lose = true;
    const lost: any[] = [];
    Date.now = () => real() + skew;
    x.d.client.sendRawTransaction = async (q: any) => {
      const tx = parseTransaction(q.serializedTransaction);
      if (lose && tx.to!.toLowerCase() === f.wallet) {
        lost.push(tx);
        skew += 20_000; // past the wait for the receipt
        return keccak256(q.serializedTransaction);
      }
      return send(q);
    };
    await x.tap(pack("g", st("b", "100")));
    assert.deepEqual([(await x.trades())[0].status, (await x.trades())[0].ref_state, lost.length], ["done", "sent", 1]);
    await tradeCron(x.d);
    assert.equal(lost.length, 1, "waits first");
    skew += 6 * 60_000;
    lose = false;
    await Promise.all([tradeCron(x.d), tradeCron(x.d)]);
    assert.equal(x.s.sent.at(-1).nonce, lost[0].nonce);
    for (let i = 0; i < 3; i++) (skew += 6 * 60_000), await tradeCron(x.d);
    assert.equal(x.s.core.get(f.wallet), E18 / 5n);
    assert.equal((await x.trades())[0].ref_state, "told");
    // Refused outright (nothing left for the network fee): tried again later, once it can.
    let refuse = true;
    x.d.client.sendRawTransaction = async (q: any) => {
      if (refuse && parseTransaction(q.serializedTransaction).to!.toLowerCase() === f.wallet) throw new Error("insufficient funds for gas");
      return send(q);
    };
    await x.tap(pack("g", st("b", "100")));
    assert.equal((await x.trades())[1].ref_state, "due");
    refuse = false;
    await tradeCron(x.d);
    assert.equal(x.s.core.get(f.wallet), (E18 * 2n) / 5n);
    assert.equal(x.s.core.get(FEE_WALLET), (E18 * 160n) / 100n);
  } finally {
    Date.now = real;
    x.web.restore();
  }
});

test("referral: tiny trades have no share, and it is paid from the wallet that traded", async () => {
  const x = setup();
  try {
    const f = await friend(x);
    await x.say(`/start r_${f.code}`);
    await x.fund("10");
    await x.tap(pack("g", st("b", "0.5")));
    assert.equal(x.s.core.get(f.wallet), undefined);
    assert.equal(x.s.core.get(FEE_WALLET), E18 / 200n, "the project gets all of it");
    await x.tap("t:wn:2");
    const [two] = await listed(x);
    x.s.core.set(two, 200n * E18);
    await x.tap(pack("g", st("b", "100", 500, 2)));
    assert.equal(x.s.core.get(f.wallet), E18 / 5n);
    assert.equal(x.s.core.get(two), 100n * E18);
  } finally {
    x.web.restore();
  }
});

/* ---------- withdraw tokens ---------- */

const OUT = "0x1234567890123456789012345678901234567890";

test("withdraw a token: pick it, address, 25 / 50 / 100% (Max) / custom, exact yes; the numbers come from the chain", async () => {
  const x = setup();
  try {
    await x.fund("1000");
    await x.tap(pack("g", st("b", "100")));
    const w = (await x.wallet())!;
    const had = 98_010n * E18;
    await x.tap("t:wd");
    assert.match(JSON.stringify(x.calls.at(-1)!.body.reply_markup), /CORE · 900.*My tokens.*Cancel/);
    await x.tap("t:wl:0:1");
    assert.match(JSON.stringify(x.calls.at(-1)!.body.reply_markup), /ROADSTER · 98,010.*Cancel/);
    await x.tap(`t:wc:${TOKEN.slice(2)}:1`);
    assert.match(x.texts().at(-1)!, /Withdraw ROADSTER/);
    assert.match(x.texts().at(-1)!, /up to 98,010 ROADSTER/);
    assert.deepEqual(x.calls.at(-1)!.body.reply_markup.inline_keyboard.flat().map((b: any) => b.text), ["25% · 24,503 ROADSTER", "50% · 49,005 ROADSTER", "Max · 98,010 ROADSTER", "✏️ Custom amount", "⬅️ Back", "Cancel"]);
    await x.tap("t:wa:25");
    for (const bad of ["hello", w, TOKEN]) await x.say(bad);
    await x.say(OUT);
    assert.match(x.texts().at(-1)!, /Send 24,502\.5 ROADSTER\?/);
    const sent = x.s.sent.length;
    assert.equal(x.s.tokens.get(OUT), undefined, "not before the yes");
    await x.yes();
    await x.yes();
    assert.equal(x.s.sent.length, sent + 1, "the same yes works once");
    assert.equal(x.s.tokens.get(OUT), had / 4n);
    assert.ok(x.texts().some((t) => /✅ <b>Sent 24,50[23](\.5)? ROADSTER/.test(t)));
    assert.equal(x.s.core.get(w), 900n * E18, "no CORE left the wallet");
    // Custom, with a wrong number, too much, then a real one.
    await x.tap(`t:wc:${TOKEN.slice(2)}:1`);
    await x.tap("t:wx");
    assert.match(x.texts().at(-1)!, /Send how much <b>ROADSTER/);
    for (const bad of ["abc", "0", "-5", "101%", "5 CORE"]) await x.say(bad);
    assert.match(x.texts().at(-1)!, /Send a number like/);
    await x.say("99999999");
    assert.match(x.texts().at(-1)!, /up to 73,507\.5 ROADSTER/);
    await x.say("1,000.25 ROADSTER");
    await x.say(OUT);
    assert.match(x.texts().at(-1)!, /Send 1,000\.25 ROADSTER\?/);
    // Changing your mind to 100% still works, and only the newest yes counts.
    const old = /t:wok:[0-9a-f]{8}/.exec(JSON.stringify(x.calls.at(-1)!.body))![0];
    await x.tap("t:wa:100");
    await x.say(OUT);
    await x.tap(old);
    assert.equal(x.s.tokens.get(w), (had * 3n) / 4n, "an older yes sends nothing");
    assert.match(x.texts().at(-1)!, /too old/);
    await x.yes();
    assert.equal(x.s.tokens.get(w), 0n);
    assert.equal(x.s.tokens.get(OUT), had);
    assert.equal(x.s.core.get(FEE_WALLET), E18, "no bot fee on withdrawals");
    // Sent out isn't sold: no made-up profit or loss.
    const p = position(await x.trades())!;
    assert.deepEqual([p.tokens, p.cost, p.realized], [0n, 0n, 0n]);
  } finally {
    x.web.restore();
  }
});

test("withdraw a token to your own other wallet, or one that isn't listed; positions show it there", async () => {
  const x = setup();
  try {
    await x.fund("1000");
    await x.tap("t:wn:2");
    const [two] = await listed(x);
    x.s.tokens.set((await x.wallet())!, 500n * E18);
    await x.tap("t:wd");
    await x.tap("t:wl:0:1");
    assert.ok(!/ROADSTER/.test(JSON.stringify(x.calls.at(-1)!.body.reply_markup)), "nothing on the chain says it was sent here");
    await x.say(OUT);
    assert.match(x.texts().at(-1)!, /Tap what you want to send first/);
    await x.say(TOKEN);
    assert.match(x.texts().at(-1)!, /Withdraw ROADSTER<\/b>[\s\S]*From: Wallet 1/);
    await x.say("50%");
    await x.tap("t:to:2");
    await x.yes();
    assert.equal(x.s.tokens.get(two), 250n * E18);
    await x.tap("t:wu:2");
    await x.tap("t:pos");
    assert.match(x.texts().at(-1)!, /Wallet 2[\s\S]*ROADSTER<\/b>: 250/);
  } finally {
    x.web.restore();
  }
});

test("withdraw a token: no CORE for the network fee, nothing held, or a token that moves nothing: a clear message", async () => {
  const x = setup();
  try {
    await x.fund("0");
    await x.tap(`t:wc:${TOKEN.slice(2)}:1`);
    assert.match(x.texts().at(-1)!, /has no ROADSTER/);
    x.s.tokens.set((await x.wallet())!, E18);
    await x.tap(`t:wc:${TOKEN.slice(2)}:1`);
    assert.match(x.texts().at(-1)!, /needs a little CORE/);
    assert.equal(x.s.sent.length, 0);
  } finally {
    x.web.restore();
  }
  for (const o of [{mute: true}, {revert: true}]) {
    const y = setup(o);
    try {
      await y.fund("5");
      y.s.tokens.set((await y.wallet())!, E18);
      await y.tap(`t:wc:${TOKEN.slice(2)}:1`);
      await y.tap("t:wa:100");
      await y.say(OUT);
      await y.yes();
      assert.equal((await y.trades())[0].status, "failed");
      assert.ok(y.texts().some((t) => /Not sent<\/b>/.test(t) && !/slippage/.test(t)));
    } finally {
      y.web.restore();
    }
  }
});

test("typed amounts: exact for any decimals, never rounded up", () => {
  const c = (decimals: number, max: bigint) => ({token: TOKEN, symbol: "USDT", decimals, max});
  assert.equal(typedAmount("30,375,816.5", c(18, 1n)), 303758165n * 10n ** 17n);
  assert.equal(typedAmount("1.5 usdt", c(6, 1n)), 1_500_000n);
  assert.equal(typedAmount("1.0000001", c(6, 1n)), null, "more digits than the token has");
  assert.equal(typedAmount("100%", c(6, 1_234_567n)), 1_234_567n);
  assert.equal(typedAmount("33.33%", c(0, 100n)), 33n);
  assert.equal(exact(1234567_500000n, 6), "1,234,567.5");
});

/* ---------- import a wallet ---------- */

const MINE = `0x${"5e".repeat(32)}` as const;
const MINE_AT = privateKeyToAccount(MINE).address.toLowerCase();

test("import: the key message is deleted first, the key is only saved encrypted, and the wallet trades", async () => {
  const x = setup();
  try {
    await x.fund("1000");
    await x.say("/wallet");
    assert.match(JSON.stringify(x.calls.at(-1)!.body.reply_markup), /Import wallet.*t:wi/);
    await x.tap("t:wi");
    assert.match(x.texts().at(-1)!, /Never send your 12 or 24 word/);
    const before = x.calls.length;
    await x.say(MINE.slice(2).toUpperCase());
    assert.equal(x.calls[before].method, "deleteMessage", "before anything else");
    assert.deepEqual(await listed(x), [MINE_AT]);
    assert.ok(x.texts().some((t) => /Imported as Wallet 2/.test(t)));
    assert.match(x.texts().at(-1)!, /You trade with <b>Wallet 1/, "not picked by itself");
    // Nowhere in what the bot saves or says.
    const tables = (await x.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{name: string}>()).results;
    for (const t of tables) assert.ok(!JSON.stringify((await x.db.prepare(`SELECT * FROM "${t.name}"`).all()).results).toLowerCase().includes(MINE.slice(2)), t.name);
    assert.ok(!JSON.stringify(x.calls.filter((c) => c.body.text).map((c) => c.body.text)).toLowerCase().includes(MINE.slice(2)));
    // It buys, pays and exports like any other.
    x.s.core.set(MINE_AT, 200n * E18);
    await x.tap(pack("g", st("b", "100", 500, 2)));
    assert.equal(x.s.core.get(MINE_AT), 100n * E18);
    assert.ok(x.s.tokens.get(MINE_AT)! > 0n);
    await x.tap("t:key2:2");
    assert.equal(keyIn(x), MINE);
  } finally {
    x.web.restore();
  }
});

test("import: a phrase, an address or a wrong key is refused and deleted; twice, or one over the limit, adds nothing", async () => {
  const x = setup();
  const gone = () => x.calls.filter((c) => c.method === "deleteMessage").length;
  try {
    await x.say("/trade");
    await x.tap("t:wi");
    const phrase = Array(12).fill("apple").join(" ");
    for (const [bad, want] of [[phrase, /recovery phrase/], [MINE_AT, /wallet's address/], ["hello", /isn't a private key/], ["0".repeat(64), /isn't a private key/], [`0x${"f".repeat(64)}`, /isn't a private key/], [MINE.slice(0, -1), /isn't a private key/]] as const) {
      const n = gone();
      await x.say(bad);
      assert.match(x.texts().at(-1)!, want);
      assert.equal(gone(), n + 1, "deleted as well");
    }
    assert.equal((await listed(x)).length, 0);
    await x.say(MINE);
    await x.tap("t:wi");
    await x.say(MINE);
    assert.ok(x.texts().some((t) => /already have this wallet: it is <b>Wallet 2/.test(t)));
    assert.equal((await listed(x)).length, 1);
    // The person's own first wallet isn't added again either.
    await x.tap("t:key2:1");
    const first = keyIn(x);
    await x.tap("t:wi");
    await x.say(first);
    assert.ok(x.texts().some((t) => /it is <b>Wallet 1/.test(t)));
    await x.tap("t:ft20");
    await x.tap("t:wi");
    assert.match(x.texts().at(-1)!, /already have 20 wallets/);
    // A key sent without being asked: deleted, not used.
    const n = gone();
    await x.say(`0x${"6f".repeat(32)}`);
    assert.equal(gone(), n + 1);
    assert.match(x.texts().at(-1)!, /looks like a private key/);
    assert.equal((await listed(x)).length, 19);
    // Cancel ends the question.
    await setPending(x.db, USER, {t: "key"});
    await x.tap("t:wal");
    await x.say("hello");
    assert.match(x.texts().at(-1)!, /To trade, send me/);
  } finally {
    x.web.restore();
  }
});

test("import: when Telegram won't delete the message, the person is told to do it", async () => {
  const x = setup({fail: (m) => (m === "deleteMessage" ? {ok: false, error_code: 400, description: "no"} : null)});
  try {
    await x.say("/trade");
    await x.tap("t:wi");
    await x.say(MINE);
    assert.ok(x.texts().some((t) => /Imported as Wallet 2[\s\S]*Please delete it yourself now/.test(t)));
  } finally {
    x.web.restore();
  }
});

test("import: tokens the wallet already had show in positions, also when they were never traded here", async () => {
  const x = setup();
  try {
    await x.say("/trade");
    await x.say(TOKEN); // the bot knows the token, nobody bought it
    await x.db.prepare("UPDATE tokens SET memeko = 1").run();
    await x.tap("t:wi");
    await x.say(MINE);
    x.s.tokens.set(MINE_AT, 1234n * E18);
    await x.tap("t:wu:2");
    await x.tap("t:pos");
    assert.match(x.texts().at(-1)!, /ROADSTER<\/b>: 1,234/);
  } finally {
    x.web.restore();
  }
});

test("one trade: first with 1% room, then a new price with the room I set, never below what I agreed to", async () => {
  const x = setup({moves: true});
  try {
    await x.fund("1000");
    const mins = () => x.s.sent.filter((t: any) => t.to.toLowerCase() === CURVE).map((t: any) => (decodeFunctionData({abi: curveTradeAbi, data: t.data}).args as any)[1] as bigint);
    const before = x.s.y;
    x.s.outside = [() => void (x.s.y = (x.s.y * 97n) / 100n)];
    await x.tap(pack("g", st("b", "100", 1000)));
    assert.ok(x.texts().some((t) => /Trying again with a new price/.test(t)));
    assert.equal(x.texts().filter((t) => /Bought/.test(t)).length, 1);
    assert.equal(x.s.core.get(FEE_WALLET), E18);
    const [first, second] = mins();
    const seen = (first * 100n) / 99n;
    assert.ok(second >= (seen * 8999n) / 10_000n && second <= (seen * 9001n) / 10_000n, "10% below the price I saw, not below the newer one");
    // Half the tokens of before: too far from what was agreed, so it stops after the one that was on its way.
    x.s.outside = [() => void (x.s.y = before / 2n)];
    const n = x.s.sent.length;
    await x.tap(pack("g", st("b", "100", 1000)));
    assert.ok(x.texts().some((t) => /The price moved too much since you chose this/.test(t)));
    assert.equal(x.s.sent.length, n + 1);
  } finally {
    x.web.restore();
  }
});

test("memeko pair tokens (BOW, NEKO, USDT): bought and sold with CORE through the helper, and only through it", async () => {
  const T = "0x993a8e9344463184e88a6b127d4c369f65ddfa17";
  const o = {live: true, down: false, graduated: false, dex: 0n};
  const asked: string[] = [];
  const no = (name: string) => Object.assign(new Error(name), {walk: (f: any) => (f({name}) ? {name} : null)});
  const client: any = {
    readContract: async ({address, functionName, args}: any) => {
      const a = address.toLowerCase();
      if (functionName === "curves" && a === PAIR_CURVE) {
        if (o.down) throw new Error("timeout");
        return [1n, 2n, 0n, 0n, 0n, 9n, 10_000_000n * E18, 100, 300, 100, 0, 0, o.graduated, CURVE, CURVE, 1n, args[0] === T ? "0x1a639e150d2210a4be4a5f0857a9151b241e7ae4" : "0x0000000000000000000000000000000000000000"];
      }
      if (functionName === "curves") return [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0, 0, 0, 0, 0, false, CURVE, CURVE, 0n];
      assert.equal(a, PAIR_SWAP);
      asked.push(functionName);
      if (!o.live) throw no("ContractFunctionZeroDataError");
      return functionName === "quoteBuy" ? args[1] * 1000n : args[1] / 1100n;
    },
    multicall: async ({contracts}: any) => contracts.map((c: any) => (o.dex ? {status: "success", result: [c.args[0], c.args[0] * o.dex]} : {status: "failure"})),
  };
  const d: any = {env: {CURVE}, client};
  const buy = (await quote(d, "buy", T, 5n * E18))!;
  assert.deepEqual([buy.venue, buy.to, buy.name, buy.out, buy.tax, buy.max], ["pair", PAIR_SWAP, "memeko curve", 5000n * E18, 100, 10_000_000n * E18]);
  const sell = (await quote(d, "sell", T, 1100n * E18))!;
  assert.deepEqual([sell.out, sell.tax, sell.max], [E18, 300, undefined]);
  assert.deepEqual((await quoteInOrder(d, "buy", T, [E18, 2n * E18]))!.map((q) => q.out), [1000n * E18, 2000n * E18]);
  o.graduated = true;
  assert.deepEqual([(await quote(d, "buy", T, E18))!.name, (await quote(d, "buy", T, E18))!.max], ["ArcherSwap", undefined]);
  // A better price on an exchange wins; an approved helper stays the market of that sell.
  o.dex = 2000n;
  assert.equal((await quote(d, "buy", T, E18))!.venue, "dex");
  assert.equal((await quote(d, "sell", T, 1100n * E18, PAIR_SWAP))!.venue, "pair");
  // No answer from the network is not "no market": a tiny pool must never take the trade instead.
  o.down = true;
  await assert.rejects(quote(d, "buy", T, E18), /timeout/);
  // Before the helper is deployed there is simply no pair price.
  Object.assign(o, {down: false, live: false, dex: 0n});
  assert.equal(await quote(d, "buy", T, E18), null);
  // People are told why, and only when it is sure.
  const why = async (t: string, code: () => Promise<any>) => (await noMarket({client: {...client, getCode: code}}, t)).message;
  assert.match(await why(T, async () => undefined), /isn't switched on here yet\. Nothing was spent/);
  assert.match(await why(T, async () => "0x60"), /found no market/);
  assert.match(await why(T, async () => { throw new Error("offline"); }), /found no market/);
  assert.match(await why("0x5555555555555555555555555555555555555555", async () => undefined), /found no market/);
  // Every other token is asked about once, and never at the helper.
  Object.assign(o, {live: true, dex: 3n});
  asked.length = 0;
  assert.equal((await quote(d, "buy", "0x5555555555555555555555555555555555555555", E18))!.venue, "dex");
  assert.equal(asked.length, 0);
});

test("pair tokens: the transaction that goes out, and the result read from the chain", async () => {
  const T = "0x993a8e9344463184e88a6b127d4c369f65ddfa17";
  const me = "0x52908400098527886e0f7030069857d2e4169ee7";
  const log = (buy: boolean, core: bigint, tokens: bigint) => ({address: PAIR_SWAP, topics: [PAIR_TRADE, pad(me), pad(T)] as string[], data: encodeAbiParameters([{type: "bool"}, {type: "uint256"}, {type: "uint256"}], [buy, core, tokens])});
  const move = (from: string, to: string, n: bigint) => ({address: T, topics: [TOPIC.transfer, pad(from as any), pad(to as any)] as any[], data: pad(`0x${n.toString(16)}`)});
  // The buy that fills the curve: 3 of the 10 CORE came back.
  assert.deepEqual(readResult({side: "buy", token: T, core: String(10n * E18)}, me, CURVE, [move(PAIR_SWAP, me, 77n), log(true, 7n * E18, 77n)]), {tokens: 77n, core: 7n * E18});
  assert.deepEqual(readResult({side: "sell", token: T, core: "0"}, me, CURVE, [move(me, PAIR_SWAP, 77n), log(false, 6n * E18, 77n)]), {tokens: 77n, core: 6n * E18});

  const x = setup();
  try {
    await x.fund("1000");
    const u = (await x.db.prepare("SELECT *, 1 AS n FROM trade_users WHERE user_id = ?").bind(String(USER)).first<any>())!;
    const q = {venue: "pair" as const, name: "memeko curve", to: PAIR_SWAP as any, path: [], out: 1000n, impact: 0, tax: 100};
    for (const side of ["buy", "sell"] as const) {
      await x.db.prepare("INSERT INTO trades (req, user_id, w, side, created_at) VALUES (?, ?, 1, ?, 1)").bind(`p:${side}`, String(USER), side).run();
      await place({...x.d, now: 1_000_000}, u, {req: `p:${side}`, side, token: T, symbol: "FAITH", decimals: 18, amount: 50n, slippage: 500, messageId: null}, {amount: 50n, fee: 0n, nonce: 0, tries: 1}, q);
    }
    const [b, s] = x.s.sent.map((t: any) => ({to: t.to.toLowerCase(), value: t.value ?? 0n, ...decodeFunctionData({abi: pairSwapAbi, data: t.data})}));
    assert.deepEqual([b.to, b.value, b.functionName, b.args!.slice(1)], [PAIR_SWAP, 50n, "buy", [990n, 1120n]]);
    assert.deepEqual([s.to, s.value, s.functionName, s.args!.slice(1)], [PAIR_SWAP, 0n, "sell", [50n, 990n, 1120n]]);
    assert.equal(String(b.args![0]).toLowerCase(), T);
  } finally {
    x.web.restore();
  }
});

test("a link to a BOW or NEKO pool opens the token, not the coin it is paid with", async () => {
  const BOW = "0x1a639e150d2210a4be4a5f0857a9151b241e7ae4", W = "0x40375c92d9faf44d2f9db9bd9ba41a3317a2404f", T = "0x716fa242c9adc2eb0c6ccb039f21b6d2d06bbdab";
  const pool = (a: string, b: string) => poolToken({readContract: async ({functionName}: any) => (functionName === "token0" ? a : b)} as any, "0x1");
  assert.deepEqual([await pool(BOW, T), await pool(T, BOW), await pool(BOW, W), await pool(W, BOW)], [T, T, BOW, BOW]);
});
