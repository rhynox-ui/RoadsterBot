import assert from "node:assert/strict";
import {test} from "node:test";
import {buttons, caption, emojiCount, MAX_EMOJI, money, passes, type Alert, type Watch} from "../src/format";

const w = (o: Partial<Watch> = {}): Watch => ({id: 1, chat_id: "-1", token: "0xabc", symbol: "ROADSTER", min_usd: 0, whale_usd: 1000, emoji: "🟢", step_usd: 10, media_type: null, media_id: null, sells: 0, source: "all", paused: 0, show_price: 1, show_mcap: 1, show_holders: 1, ignore_mev: 1, min_mcap: 0, max_mcap: 0, links: "[]", ...o});
const a = (o: Partial<Alert> = {}): Alert => ({
  symbol: "ROADSTER", name: "Roadster", token: "0x9bef3427e345dede701f75d3255e8e329df7e7fe", isBuy: true, usd: 55, quoteAmount: 163, quoteSymbol: "CORE", tokenAmount: 1_250_000,
  trader: "0x3333333333333333333333333333333333333333", tx: `0x${"ab".repeat(32)}`, priceUsd: 0.000044, mcapUsd: 44_000, holders: 12, source: "curve", progress: 42.5,
  dex: "", memeko: true, pool: "0x8692374f762a228f14c9d8fe83cbfc25262ac0b1", site: "https://www.memeko.fun", ...o,
});

test("emoji bar: one per step, at least 1, capped", () => {
  assert.equal(emojiCount(55, 10), 5);
  assert.equal(emojiCount(3, 10), 1);
  assert.equal(emojiCount(null, 10), 1);
  assert.equal(emojiCount(1e9, 10), MAX_EMOJI);
});

test("filters: min buy, sells, source, paused", () => {
  assert.equal(passes(w(), {isBuy: true, usd: 5, source: "curve"}), true);
  assert.equal(passes(w({min_usd: 15}), {isBuy: true, usd: 5, source: "curve"}), false);
  assert.equal(passes(w({min_usd: 15}), {isBuy: true, usd: null, source: "curve"}), false);
  assert.equal(passes(w(), {isBuy: false, usd: 500, source: "dex"}), false);
  assert.equal(passes(w({sells: 1}), {isBuy: false, usd: 500, source: "dex"}), true);
  assert.equal(passes(w({source: "dex"}), {isBuy: true, usd: 5, source: "curve"}), false);
  assert.equal(passes(w({source: "curve"}), {isBuy: true, usd: 5, source: "curve"}), true);
  assert.equal(passes(w({paused: 1}), {isBuy: true, usd: 5, source: "curve"}), false);
});

test("caption: buy before graduation", () => {
  const c = caption(a(), w());
  assert.match(c, /<b>\$ROADSTER Buy!<\/b>/);
  assert.ok(c.includes("🟢".repeat(5) + "\n") && !c.includes("🟢".repeat(6)));
  assert.match(c, /\$55\.00 \(163 CORE\)/);
  assert.match(c, /Bonding 42\.5%/);
  assert.match(c, /MCap \$44,000/);
  assert.match(c, /Holders 12/);
  assert.match(c, /Price \$0\.0000440/);
  assert.match(c, /CA: <code>0x9bef/);
  assert.doesNotMatch(c, /WHALE/);
  assert.ok(c.length < 1024, "fits a Telegram caption");
});

test("caption: whale header and tier", () => {
  const c = caption(a({usd: 2500}), w());
  assert.match(c, /WHALE BUY/);
  assert.match(c, /Whale/);
});

test("caption: after graduation shows the DEX, price can be hidden", () => {
  const c = caption(a({source: "dex", dex: "ArcherSwap", progress: null}), w({show_price: 0}));
  assert.match(c, /ArcherSwap · 🎓 Graduated/);
  assert.doesNotMatch(c, /Bonding/);
  assert.doesNotMatch(c, /Price/);
});

test("caption: names are escaped", () => {
  assert.match(caption(a({symbol: "<b>X"}), w()), /\$&lt;b&gt;X Buy/);
});

test("caption with a huge buy stays under the caption limit", () => {
  assert.ok(caption(a({usd: 5e6}), w({step_usd: 1})).length < 1024);
});

test("the buy link is under the CA; buttons: Copy CA, then the group's own, three in a row", () => {
  assert.match(caption(a(), w()), /CA: <code>0x9bef3427e345dede701f75d3255e8e329df7e7fe<\/code>\n🛒 <a href="https:\/\/www\.memeko\.fun\/token\/0x9bef3427e345dede701f75d3255e8e329df7e7fe\/">Buy \$ROADSTER<\/a>$/);
  const links = ["Website", "Play", "X", "Core Trending"].map((text) => ({text, url: "https://t.me/a"}));
  const b = buttons(a(), {links: JSON.stringify(links)});
  assert.deepEqual(b.inline_keyboard.map((r) => r.map((x) => x.text)), [["Copy CA"], ["Website", "Play", "X"], ["Core Trending"]]);
  assert.deepEqual(b.inline_keyboard[0][0], {text: "Copy CA", copy_text: {text: "0x9bef3427e345dede701f75d3255e8e329df7e7fe"}});
  assert.match(caption(a({memeko: false, source: "dex", pool: "0xpool"}), w()), /geckoterminal\.com\/core\/pools\/0xpool/);
});

test("money", () => {
  assert.equal(money(1234567), "$1.23M");
  assert.equal(money(15), "$15.00");
  assert.equal(money(0.000001678), "$0.00000168");
});
