// "My tokens": every token in the wallet can be withdrawn, wherever it came from.
import assert from "node:assert/strict";
import {test} from "node:test";
import {isLure} from "../src/trade/found";
import {E18, setup, TOKEN, USER} from "./core";

type X = ReturnType<typeof setup>;
const OUT = "0x1234567890123456789012345678901234567890";
const last = (x: X) => [...x.calls].reverse().find((c) => c.method === "sendMessage" || c.method === "editMessageText")!.body;
const text = (x: X) => String(last(x).text);
const btns = (x: X): {text: string; callback_data: string}[] => {
  const m = last(x).reply_markup;
  return ((typeof m === "string" ? JSON.parse(m) : m)?.inline_keyboard ?? []).flat();
};
const addr = (n: number) => `0x${n.toString(16).padStart(40, "a")}`;
/** Sends a token to a wallet from outside the bot. */
function gift(x: X, token: string, to: string, n: bigint, o: {symbol?: string; name?: string; decimals?: number; block?: number} = {}) {
  const t = x.s.others.get(token) ?? {name: o.name ?? o.symbol ?? "Token", symbol: o.symbol ?? "TOK", decimals: o.decimals ?? 18, has: new Map<string, bigint>()};
  t.has.set(to, (t.has.get(to) ?? 0n) + n);
  x.s.others.set(token, t);
  x.s.moved.push({token, to, block: o.block ?? x.s.head - 1000});
}
async function open(o: Parameters<typeof setup>[0] = {}) {
  const x = setup(o);
  await x.fund("100");
  return {x, w: (await x.wallet())!};
}

test("withdraw asks CORE or my tokens; a token sent in from outside is listed and goes out", async () => {
  const {x, w} = await open();
  try {
    gift(x, addr(1), w, 2_500_000n, {symbol: "USDT", decimals: 6});
    gift(x, addr(2), w, 7n * E18, {symbol: "WEN"});
    await x.tap("t:wd");
    assert.deepEqual(btns(x).map((b) => b.text), ["CORE · 100", "🪙 My tokens", "⬅️ Back", "Cancel"]);
    await x.tap(btns(x)[1].callback_data);
    assert.match(text(x), /My tokens<\/b> · Wallet 1\n2 tokens\./);
    assert.deepEqual(btns(x).slice(0, 2).map((b) => b.text).sort(), ["USDT · 2.5", "WEN · 7"]);
    await x.tap(btns(x).find((b) => /USDT/.test(b.text))!.callback_data);
    assert.match(text(x), /Withdraw USDT/);
    await x.tap("t:wa:100");
    await x.say(OUT);
    assert.match(text(x), /Send 2\.5 USDT\?/);
    assert.equal(x.s.sent.length, 0, "not before the yes");
    await x.yes();
    assert.equal(x.s.others.get(addr(1))!.has.get(OUT), 2_500_000n);
    assert.equal(x.s.others.get(addr(1))!.has.get(w), 0n);
    // Gone from the list; the other one stays.
    await x.tap("t:wl:0:1");
    assert.deepEqual(btns(x).slice(0, 1).map((b) => b.text), ["WEN · 7"]);
    assert.match(text(x), /1 token\./);
  } finally {
    x.web.restore();
  }
});

test("only new blocks are read the next time, and a token that came since is there", async () => {
  const {x, w} = await open();
  try {
    gift(x, addr(1), w, E18, {symbol: "OLD", block: 50});
    await x.tap("t:wl:0:1");
    assert.match(btns(x)[0].text, /OLD · 1/, "back to the first block");
    x.s.head += 500;
    x.s.asked.length = 0;
    gift(x, addr(2), w, E18, {symbol: "NEW", block: x.s.head - 1});
    await x.tap("t:wl:0:1");
    assert.deepEqual(btns(x).slice(0, 2).map((b) => b.text), ["NEW · 1", "OLD · 1"]);
    assert.ok(x.s.asked.length === 1 && x.s.asked[0][1] - x.s.asked[0][0] < 1000, JSON.stringify(x.s.asked));
  } finally {
    x.web.restore();
  }
});

test("a network that refuses long questions gets shorter ones; one that answers nothing still shows the known tokens", async () => {
  const {x, w} = await open();
  const log = console.log;
  console.log = () => undefined;
  try {
    x.s.head = 3_000_000;
    x.s.widest = 1_300_000;
    gift(x, addr(1), w, E18, {symbol: "DEEP", block: 9});
    await x.tap("t:wl:0:1");
    assert.match(btns(x)[0].text, /DEEP · 1/);
    const y = await open();
    y.x.s.widest = -1;
    y.x.s.tokens.set(y.w, 5n * E18);
    await y.x.db.prepare("INSERT OR REPLACE INTO tokens (address, name, symbol, decimals, supply, memeko, updated_at) VALUES (?, 'Roadster', 'ROADSTER', 18, '1', 1, 1)").bind(TOKEN).run();
    await y.x.tap("t:wl:0:1");
    assert.match(btns(y.x)[0].text, /ROADSTER · 5/);
    y.x.web.restore();
  } finally {
    console.log = log;
    x.web.restore();
  }
});

test("pages of eight; NFTs and empty ones are not listed; link names are left out and said so; twins show their address", async () => {
  const {x, w} = await open();
  try {
    for (let i = 1; i <= 18; i++) gift(x, addr(i), w, BigInt(i) * E18, {symbol: `T${i}`});
    gift(x, addr(30), w, 0n, {symbol: "EMPTY"});
    gift(x, addr(31), w, E18, {symbol: "USDT", name: "Visit usdt-gift.com to claim"});
    x.s.moved.push({token: addr(32), to: w, block: 5, nft: true});
    gift(x, addr(33), w, E18, {symbol: "T1"});
    await x.tap("t:wl:0:1");
    assert.match(text(x), /19 tokens\.[\s\S]*1 left out/);
    const all: string[] = [];
    for (let p = 0; p < 3; p++) {
      if (p) await x.tap(btns(x).find((b) => b.text === "▶️")!.callback_data);
      assert.ok(btns(x).some((b) => b.text === `${p + 1} / 3`));
      all.push(...btns(x).filter((b) => b.callback_data.startsWith("t:wc:")).map((b) => b.text));
    }
    assert.equal(new Set(all).size, 19);
    assert.ok(all.includes(`T1 (…${addr(1).slice(-4)}) · 1`) && all.includes(`T1 (…${addr(33).slice(-4)}) · 1`));
    assert.ok(btns(x).every((b) => new TextEncoder().encode(b.callback_data).length <= 64));
    // Its address still works for one that was left out.
    await x.say(addr(31));
    assert.match(text(x), /Withdraw USDT/);
  } finally {
    x.web.restore();
  }
});

test("many wallets: the tokens added up, and sent from each", async () => {
  const {x} = await open();
  try {
    await x.tap("t:ft5");
    const ws = [(await x.wallet())!, ...((await x.db.prepare("SELECT address FROM trade_wallets WHERE user_id = ? ORDER BY n").bind(String(USER)).all<{address: string}>()).results ?? []).map((r) => r.address.toLowerCase())];
    for (const w of ws) x.s.core.set(w, E18);
    gift(x, addr(1), ws[1], 2n * E18, {symbol: "WEN"});
    gift(x, addr(1), ws[4], 3n * E18);
    await x.tap("t:fl:0");
    assert.ok(btns(x).some((b) => /WEN/.test(b.text)), "nothing ticked yet: of all wallets");
    await x.tap("t:f+all");
    await x.tap("t:foc");
    assert.ok(btns(x).some((b) => /^CORE · (5|4\.9\d*)$/.test(b.text)) && btns(x).some((b) => b.callback_data === "t:fl:0"));
    await x.tap("t:fl:0");
    assert.match(text(x), /My tokens<\/b> · 5 wallets/);
    assert.equal(btns(x)[0].text, "WEN · 5");
    await x.tap(btns(x)[0].callback_data);
    await x.tap("t:fa100");
    await x.say(OUT);
    await x.tap(btns(x).find((b) => b.callback_data.startsWith("t:fk:"))!.callback_data);
    assert.equal(x.s.others.get(addr(1))!.has.get(OUT), 5n * E18);
  } finally {
    x.web.restore();
  }
});

test("a token whose transfer burns a huge network fee is stopped", async () => {
  const {x, w} = await open();
  try {
    gift(x, addr(1), w, E18, {symbol: "TRAP"});
    await x.tap(`t:wc:${addr(1).slice(2)}:1`);
    await x.tap("t:wa:100");
    await x.say(OUT);
    x.s.gas = 20_000_000n;
    await x.yes();
    assert.equal(x.s.sent.length, 0);
    assert.ok(x.texts().some((t) => /very high network fee/.test(t)));
  } finally {
    x.web.restore();
  }
});

test("which names count as a lure", () => {
  for (const n of ["claim at usdt.gift", "https://x.y", "Visit core-drop.xyz", "t.me/free", "USDC Airdrop"]) assert.ok(isLure(n), n);
  for (const n of ["Roadster", "WEN on Core", "USDT", "stCORE", "Bridged USDC.e", "Core Dog 2.0", "Proclaimer", "SolvBTC.b"]) assert.ok(!isLure(n), n);
});
