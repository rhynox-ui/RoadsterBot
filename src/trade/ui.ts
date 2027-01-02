// Texts and buttons for trading. Every button carries the full choice (token, side, amount, slippage), so a trade does
// exactly what its own card says, also on an older card.
import {formatUnits, parseUnits} from "viem";
import {addressUrl, txUrl} from "../chain";
import {amount, esc, money, short} from "../format";
import type {Info} from "./info";
import type {Position, Trade} from "./store";

/** Core has no private way to send a trade, so this never says trades are hidden. */
export const MEV_LINE = "🛡 MEV protection: on";
const MEV_TEXT = "Trading bots can only take what your slippage leaves open. So each trade first goes out with 1% at most, even when your setting is higher. If the network turns it down, I try again with a new price.";

export interface State {
  token: string;
  side: "b" | "s";
  /** CORE to spend, or % to sell. "" = not picked yet. */
  amt: string;
  /** Hundredths of a percent: 500 = 5%. */
  slip: number;
  /** The wallet this card trades with, from 1. */
  w: number;
}

export const BUY_AMOUNTS = ["100", "500"];
export const SELL_PARTS = ["25", "50", "75", "100"];
export const SLIPS = [100, 500, 1000, 1500];
export const MAX_SLIP = 5000;

/** Telegram allows 64 characters. No wallet number at the end = wallet 1, so cards from before stay right. */
export const pack = (op: string, s: State) => `t:${op}:${s.token.slice(2)}:${s.side}:${s.amt}:${s.slip}${s.w > 1 ? `:${s.w}` : ""}`;
export function unpack(data: string): {op: string; s: State} | null {
  const m = /^t:([a-z]):([0-9a-f]{40}):([bs]):(\d{0,7}(?:\.\d{1,6})?):(\d{1,4})(?::([2-9]|1\d|20))?$/.exec(data);
  if (!m || m[4].length > 9 || Number(m[5]) > MAX_SLIP) return null;
  if (m[3] === "s" && m[4] && !(Number.isInteger(Number(m[4])) && Number(m[4]) >= 1 && Number(m[4]) <= 100)) return null;
  return {op: m[1], s: {token: `0x${m[2]}`, side: m[3] as "b" | "s", amt: m[4], slip: Number(m[5]), w: Number(m[6] ?? 1)}};
}

/** "1,500.5" → "1500.5". Null when it isn't an amount the buttons can carry. */
export function cleanAmount(text: string): string | null {
  const v = text.trim().replace(/,/g, "").replace(/\s*core$/i, "");
  if (!/^\d{1,7}(\.\d{1,6})?$/.test(v) || !(Number(v) > 0)) return null;
  const s = v.replace(/^0+(?=\d)/, "").slice(0, 9).replace(/\.$/, "");
  return Number(s) > 0 ? s : null;
}
export function cleanPercent(text: string, max: number): number | null {
  const v = Number(text.trim().replace("%", ""));
  return Number.isFinite(v) && v > 0 && v <= max ? v : null;
}

export const n18 = (v: bigint, dec = 18) => Number(formatUnits(v, dec));
export const core = (v: bigint) => `${amount(n18(v))} CORE`;
export const pct = (bps: number) => `${bps / 100}%`;
const usdOf = (v: number | null) => (v !== null && v > 0 ? ` ≈ ${money(v)}` : "");
const signed = (v: number, f: (n: number) => string) => `${v < 0 ? "-" : "+"}${f(Math.abs(v))}`;
type Btn = {text: string; callback_data?: string; url?: string};
export type Markup = {inline_keyboard: Btn[][]};
export const MENU_BTN: Btn = {text: "🏠 Menu", callback_data: "t:menu"};
/** On a page: the page before. */
export const BACK: Btn = {text: "⬅️ Back", callback_data: "t:back"};
/** On a question or notice: the page it came from. */
export const STEP_BACK: Btn = {text: "⬅️ Back", callback_data: "t:re"};
export const backOnly: Markup = {inline_keyboard: [[STEP_BACK]]};

export interface CardData {
  info: Info;
  s: State;
  held: bigint;
  core: bigint;
  coreUsd: number | null;
  /** What this trade gives now, from the exchange itself. */
  est: {out: bigint; name: string; impact: number; over: boolean; tax: number} | null;
  feeBps: number;
  pos: Position | null;
  /** What the held tokens would sell for now. */
  worth: bigint | null;
  /** How many wallets the person has. */
  wallets: number;
}

/** Buttons in rows. Telegram shows at most eight in one row. */
export const grid = <T>(btns: T[], per: number): T[][] => Array.from({length: Math.ceil(btns.length / per)}, (_, r) => btns.slice(r * per, (r + 1) * per));

export const walletName = (n: number) => `Wallet ${n}`;

export function profit(p: Position | null, worth: bigint | null, held: bigint): {pct: number; core: number} | null {
  if (!p || p.tokens <= 0n || p.cost <= 0n || worth === null || held <= 0n) return null;
  // Only the part bought here: tokens sent in from outside have no known cost.
  const mine = p.tokens > held ? held : p.tokens;
  const value = (worth * mine) / held;
  const cost = (p.cost * mine) / p.tokens;
  if (cost <= 0n) return null;
  return {pct: (Number(value) / Number(cost) - 1) * 100, core: n18(value) - n18(cost)};
}

const profitLine = (g: {pct: number; core: number}, usd: number | null) => `${g.pct >= 0 ? "🟢" : "🔴"} <b>PnL: ${signed(g.pct, (n) => `${n.toFixed(2)}%`)}</b> · ${signed(g.core, (n) => `${amount(n)} CORE`)}${usd ? ` (${signed(g.core * usd, money)})` : ""}`;

export function cardText(c: CardData): string {
  const {info: i, s} = c;
  const sym = esc(i.symbol.slice(0, 16));
  const lines = [
    `🪙 <b>${esc(i.name.slice(0, 40))}</b> (${sym})`,
    i.bonding !== null ? `🏁 memeko curve • ${i.bonding.toFixed(1)}% to graduation` : `🔄 ${esc(c.est?.name ?? "Core")}${i.memeko ? " • 🎓 Graduated" : ""}`,
    `<code>${i.address}</code>`,
    "",
    `💵 Price: ${i.priceUsd === null ? "n/a" : money(i.priceUsd)}`,
  ];
  if (i.mcap !== null) lines.push(`📊 Mcap: ${money(i.mcap)}`);
  if (i.liq !== null) lines.push(`💧 Liq: ${money(i.liq)}${i.mcap ? ` • ${((i.liq / i.mcap) * 100).toFixed(2)}% of mcap` : ""}`);
  const day = [i.change === null ? "" : `📈 24h: ${signed(i.change, (n) => `${n.toFixed(2)}%`)}`, i.vol === null ? "" : `🔊 Vol: ${money(i.vol)}`].filter(Boolean);
  if (day.length) lines.push(day.join(" • "));
  if (i.holders !== null) lines.push(`👥 Holders: ${i.holders.toLocaleString("en-US")}`);
  lines.push(`🔗 ${[...i.links, {text: "Scan", url: addressUrl(i.address)}].map((l) => `<a href="${esc(l.url).replace(/"/g, "&quot;")}">${l.text}</a>`).join(" • ")}`, "");
  const held = n18(c.held, i.decimals);
  const heldLine = `🎒 You hold: ${amount(held)} ${sym}${usdOf(i.priceUsd === null ? null : held * i.priceUsd)}`;
  const g = profit(c.pos, c.worth, c.held);
  if (s.side === "b") {
    lines.push(`🟢 <b>BUY ${sym}</b>`, `💳 Amount: ${s.amt ? `${amount(Number(s.amt))} CORE${usdOf(c.coreUsd ? Number(s.amt) * c.coreUsd : null)}` : "Not selected"}`);
    if (c.est && s.amt) lines.push(c.est.over ? "⚠️ More than memeko allows in one buy. Pick less." : `🎯 You get: ≈ ${amount(n18(c.est.out, i.decimals))} ${sym}`);
  } else {
    lines.push(`🔴 <b>SELL ${sym}</b>`, `💳 Amount: ${s.amt ? `${s.amt}% (${amount((held * Number(s.amt)) / 100)} ${sym})` : "Not selected"}`);
    if (c.est && s.amt && c.est.out > 0n) lines.push(`💰 You get: ≈ ${core(c.est.out)}${usdOf(c.coreUsd ? n18(c.est.out) * c.coreUsd : null)}`);
  }
  if (c.est?.tax) lines.push(`🧾 This token takes a ${pct(c.est.tax)} tax on ${s.side === "b" ? "buys" : "sells"}`);
  if (c.est && s.amt && c.est.impact >= 0.05) lines.push(`⚠️ This size moves the price by ${(c.est.impact * 100).toFixed(0)}%`);
  lines.push(`⚙️ Slippage: ${pct(s.slip)}${c.feeBps ? ` • Fee: ${pct(c.feeBps)}` : ""}`, heldLine);
  if (g) lines.push(profitLine(g, c.coreUsd));
  lines.push(`👛 ${c.wallets > 1 ? walletName(s.w) : "Wallet"}: ${core(c.core)}${usdOf(c.coreUsd ? n18(c.core) * c.coreUsd : null)}`);
  return lines.join("\n");
}

/** Up to five wallets side by side, more with arrows. */
function walletRow(s: State, wallets: number): Btn[] {
  const to = (text: string, w: number): Btn => ({text, callback_data: pack("w", {...s, amt: "", w})});
  if (wallets <= 5) return Array.from({length: wallets}, (_, k) => to(`${s.w === k + 1 ? "✓ " : ""}👛 ${k + 1}`, k + 1));
  return [to("◀️", s.w > 1 ? s.w - 1 : wallets), to(`👛 ${s.w} of ${wallets}`, s.w), to("▶️", s.w < wallets ? s.w + 1 : 1)];
}

export function cardButtons(i: Info, s: State, site: string, has: boolean, wallets = 1): Markup {
  const buy = s.side === "b";
  const to = (text: string, on: boolean, next: Partial<State>): Btn => ({text: `${on ? "✓ " : ""}${text}`, callback_data: pack("c", {...s, ...next})});
  const opts = buy ? BUY_AMOUNTS.map((v) => to(`${v} CORE`, s.amt === v, {amt: v})) : SELL_PARTS.map((v) => to(`${v}%`, s.amt === v, {amt: v}));
  const own = s.amt && !(buy ? BUY_AMOUNTS : SELL_PARTS).includes(s.amt);
  const sym = i.symbol.slice(0, 16);
  return {
    inline_keyboard: [
      [
        {text: buy ? "🟢 BUY ✓" : "🟢 BUY", callback_data: pack("c", {...s, side: "b", amt: buy ? s.amt : ""})},
        {text: buy ? `🔴 SELL${has ? "" : " 🔒"}` : "🔴 SELL ✓", callback_data: pack("c", {...s, side: "s", amt: buy ? "" : s.amt})},
      ],
      ...(wallets > 1 ? [walletRow(s, wallets), [{text: "🚗 Use many wallets at once", callback_data: pack("f", {...s, amt: "", w: 1})}]] : []),
      opts,
      [{text: own ? `✓ ${s.amt}${buy ? " CORE" : "%"} ✏️` : "✏️ Custom", callback_data: pack("x", s)}],
      [...SLIPS.map((v) => to(pct(v), s.slip === v, {slip: v})), {text: SLIPS.includes(s.slip) ? "✏️" : `✓ ${pct(s.slip)}`, callback_data: pack("y", s)}],
      [{text: `${buy ? "🟢 BUY" : "🔴 SELL"} — ${s.amt ? `${s.amt}${buy ? " CORE" : "%"} ` : ""}${sym}`, callback_data: pack("g", s)}],
      [{text: "📈 Chart / Dex", url: i.memeko ? `${site}/token/${i.address}/` : `https://www.geckoterminal.com/core/tokens/${i.address}`}, {text: "🔄 Refresh", callback_data: pack("r", s)}],
      [{text: "📊 PnL", callback_data: pack("p", s)}, ...(has ? [{text: "📤 Withdraw", callback_data: `t:wc:${i.address.toLowerCase().slice(2)}:${s.w}`}] : [])],
      [BACK, MENU_BTN],
    ],
  };
}

export const menuText = (address: string, bal: bigint, usd: number | null, name = "", auto = {on: false, spend: ""}, total: {n: number; bal: bigint} | null = null) =>
  [
    `🏎️ <b>Roadster Trade</b> · Auto buy ${auto.on ? "🟢 ON" : "🔴 OFF"}`,
    ...(auto.spend ? [auto.spend, ""] : []),
    "The fastest way to trade <b>any Core token</b> from Telegram. memeko launches, ArcherSwap and the other Core exchanges, in one tap.",
    "",
    "• Send a <b>token address</b>, memeko link or $TICKER to pull up a buy card",
    `• You trade with <b>CORE</b>.${bal > 0n ? "" : " Fund your wallet to start"}`,
    "",
    `👛 ${name || "Balance"}: <b>${core(bal)}</b>${usdOf(usd ? n18(bal) * usd : null)}`,
    `<code>${address}</code>`,
    ...(total ? ["", `💰 Total in your ${total.n} wallets: <b>${core(total.bal)}</b>${usdOf(usd ? n18(total.bal) * usd : null)}`] : []),
    "",
    "Tap a button below. 👇",
  ].join("\n");

export const MENU: Markup = {
  inline_keyboard: [
    [{text: "💰 Buy", callback_data: "t:buy"}, {text: "📊 Positions", callback_data: "t:pos"}],
    [{text: "👛 Wallet", callback_data: "t:wal"}, {text: "⚙️ Settings", callback_data: "t:set"}],
    [{text: "📤 Withdraw", callback_data: "t:wd"}, {text: "🔑 Export key", callback_data: "t:key"}],
    [{text: "🚗 My fleet: many wallets at once", callback_data: "t:f"}],
    [{text: "⚡ Auto buy", callback_data: "t:au"}],
    [{text: "🎁 Refer & earn", callback_data: "t:ref"}],
    [{text: "🔔 Group bot: buy alerts & raids", callback_data: "t:alerts"}],
    [{text: "🌐 Roadster", url: "https://roadsterx.site/"}, {text: "❓ Help", callback_data: "t:help"}],
  ],
};

export const GROUP_BUTTONS: Markup = {inline_keyboard: [[{text: "🔔 Group bot", callback_data: "t:alerts"}], [STEP_BACK, MENU_BTN]]};

export const settingsText = (slip: number, fee: number) =>
  ["⚙️ <b>Settings</b>", "", `Slippage: <b>${pct(slip)}</b>`, "How much the price may move while your trade goes through. Higher = fewer failed trades, but maybe a worse price.", "", MEV_LINE, MEV_TEXT, ...(fee ? ["", `Bot fee: ${pct(fee)} of each buy and sell`] : [])].join("\n");
export const settingsButtons = (slip: number): Markup => ({
  inline_keyboard: [SLIPS.map((v) => ({text: `${v === slip ? "✓ " : ""}${pct(v)}`, callback_data: `t:sl:${v}`})), [BACK, MENU_BTN]],
});

export const HELP = [
  "❓ <b>How to trade</b>",
  "",
  "1️⃣ Tap 👛 Wallet and send <b>CORE</b> (Core network) to your address",
  "2️⃣ Send me a <b>token address</b>, memeko link or $TICKER",
  "3️⃣ Pick an amount, then tap 🟢 <b>BUY</b>",
  "4️⃣ To sell: 📊 Positions → 🔴 Sell → pick how much",
  "",
  "📤 Withdraw sends your CORE or any token to any wallet, from one wallet or from many at once.",
  "👛 Wallet → ➕ New wallet: have up to 20 wallets, and tap one to trade with it.",
  "🚗 My fleet (/fleet): tick many wallets, then buy, sell or withdraw with all of them at once. Distribute (/distribute) shares CORE or a token from one wallet to the others: tick them, tap 25%, 50%, Max or your own amount, then confirm.",
  "⚡ Auto buy (/autobuy): off until you turn it on. Then a pasted token address is bought at once, with the setup you prepared.",
  "👛 Wallet → 📥 Import wallet: use a wallet you already have.",
  "🎁 Refer & earn (/referral): bring friends and get paid for every trade they make.",
  "🔑 Export key shows your wallet's key, or puts the keys of many wallets in one locked file. Save it, and never share it.",
  "🗑 Delete wallet removes one wallet or your whole fleet. You can undo it for 30 days. If you delete Wallet 1, you get a new one in its place. Key not safe any more? 🆕 New Wallet 1 now gives you a new wallet at once, also with coins in the old one.",
  "",
  "Using me in a group? Open the group guide for alerts, raids and protection.",
].join("\n");
export const HELP_BUTTONS: Markup = {inline_keyboard: [[{text: "📖 Group guide", callback_data: "h:menu"}], [BACK, MENU_BTN]]};

export const walletText = (address: string, bal: bigint, usd: number | null) =>
  [
    "👛 <b>Your trading wallet</b>",
    `<code>${address}</code>`,
    `Balance: <b>${core(bal)}</b>${usdOf(usd ? n18(bal) * usd : null)}`,
    "",
    "Send only coins on the <b>Core</b> network to this address.",
    "The bot keeps the key encrypted and trades only when you tap a button. Keep here only what you trade with, and save your key: <b>Export key</b>.",
    "",
    `<a href="${addressUrl(address)}">View on CoreScan</a>`,
  ].join("\n");
export const IMPORT = [
  "📥 <b>Import a wallet</b>",
  "Send me the <b>private key</b> of the wallet you want to trade with. I delete your message right away and keep the key encrypted.",
  "",
  "⚠️ Use a wallet with only what you trade with, not the one with your savings.",
  "⚠️ Never send your 12 or 24 word recovery phrase.",
  "",
  "In your wallet app you find it under the account's details, as <b>Show private key</b> or <b>Export private key</b>.",
].join("\n");

/** More than one wallet: all of them, and which one is in use. */
export const walletsText = (ws: {n: number; address: string; bal: bigint}[], on: number, usd: number | null) =>
  [
    "👛 <b>Your trading wallets</b>",
    `You trade with <b>${walletName(on)}</b>. Tap another one to switch.`,
    "",
    ...ws.flatMap((w) => [`${w.n === on ? "✅" : "▫️"} <b>${walletName(w.n)}</b>: ${core(w.bal)}${usdOf(usd ? n18(w.bal) * usd : null)}`, `<code>${w.address}</code>`]),
    "",
    "Send only coins on the <b>Core</b> network. Every wallet has its own key: save each one with <b>Export key</b>.",
    "📤 Withdraw asks which wallets first. 🔑 Export key and 📊 Positions are for the wallet you trade with.",
  ].join("\n");
export const walletButtons = (ns: number[], on: number, next: number | undefined, gone: boolean): Markup => {
  const count = ns.length;
  const pick = count > 1 ? ns.map((n): Btn => ({text: `${on === n ? "✓ " : ""}${count > 6 ? n : walletName(n)}`, callback_data: `t:wu:${n}`})) : [];
  return {
    inline_keyboard: [
      ...grid(pick, count > 6 ? 5 : 3),
      [{text: "🚗 My fleet: many wallets at once", callback_data: "t:f"}],
      ...(next ? [[{text: "➕ New wallet", callback_data: `t:wn:${next}`}, {text: "📥 Import wallet", callback_data: "t:wi"}]] : []),
      [{text: "📤 Withdraw", callback_data: "t:wd"}, {text: "🔑 Export key", callback_data: "t:key"}],
      [{text: "🗑 Delete wallet", callback_data: "t:d"}],
      [{text: "🔄 Refresh", callback_data: "t:wal"}, BACK, MENU_BTN],
    ],
  };
};

export const referText = (r: {link: string; joined: number; active: number; earned: number; address: string}) =>
  [
    "🎁 <b>Refer &amp; earn</b>",
    "Bring people here and get <b>20% of the trading fee</b> from every trade they make.",
    "",
    "Your link (tap to copy):",
    `<code>${r.link}</code>`,
    "",
    `👥 Joined: <b>${r.joined}</b> • Trading: <b>${r.active}</b>`,
    `💰 Earned: <b>${amount(r.earned)} CORE</b>`,
    "",
    "Your part comes in CORE right after each trade. Nothing to claim. It goes to your Wallet 1:",
    `<code>${r.address}</code>`,
    "",
    "It counts for people who haven't traded here before.",
  ].join("\n");
export const referButtons = (link: string): Markup => ({
  inline_keyboard: [
    [{text: "📤 Share my link", url: `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent("Trade any Core token in Telegram with Roadster Trade 🏎️")}`}],
    [{text: "🔄 Refresh", callback_data: "t:ref"}, BACK, MENU_BTN],
  ],
});
export const earnedText = (sum: number, n: number) => `🎁 <b>You earned ${amount(sum)} CORE</b> from ${n === 1 ? "a trade" : `${n} trades`} by people you brought. It's in your Wallet 1.`;

const link = (hash: string | null) => (hash ? `\n<a href="${txUrl(hash)}">🔎 View transaction</a>` : "");
export const sentText = (t: Trade) => `⏳ <b>Confirming</b>${t.side === "withdraw" ? "" : ` on ${esc(t.route)}`}…${link(t.hash)}`;

/** The end of a trade, from the numbers on the chain. */
export function resultText(t: Trade): string {
  const sym = esc(t.symbol.slice(0, 16));
  const n = `${amount(n18(BigInt(t.tokens), t.decimals))} ${sym}`;
  const fee = BigInt(t.fee);
  if (t.status === "failed") return `❌ <b>${t.side === "withdraw" ? "Not sent" : `${t.side === "buy" ? "Buy" : "Sell"} didn't go through`}</b>\n${t.hash ? "The network turned it down. Only the small network fee was used." : ""}${t.hash && t.side !== "withdraw" ? " The price may have moved: try again or raise the slippage." : ""}${t.hash ? "" : `Nothing was ${t.side === "withdraw" ? "sent" : "traded"}. Please try again.`}${link(t.hash)}`;
  if (t.side === "withdraw") return `✅ <b>Sent ${t.token ? n : core(BigInt(t.core))}</b>\nTo: <code>${esc(t.route)}</code>${link(t.hash)}`;
  if (t.side === "buy") return `✅ <b>Bought ${n}</b>\n💳 Spent: ${core(BigInt(t.core))} on ${esc(t.route)}${link(t.hash)}`;
  return `✅ <b>Sold ${n}</b>\n💰 Received: ${core(BigInt(t.core) - fee)} on ${esc(t.route)}${link(t.hash)}`;
}

export function pnlText(i: Pick<Info, "name" | "symbol" | "decimals">, p: Position | null, worth: bigint | null, held: bigint, usd: number | null): string {
  const sym = esc(i.symbol.slice(0, 16));
  const head = `📊 <b>PnL: ${esc(i.name.slice(0, 40))}</b> (${sym})`;
  if (!p) return `${head}\n\nYou haven't traded this token here yet.`;
  const g = profit(p, worth, held);
  const real = n18(p.realized);
  return [
    head,
    "",
    `💳 Bought for: ${core(p.spent)}`,
    `💰 Sold for: ${core(p.received)}`,
    `🎒 Holding: ${amount(n18(held, i.decimals))} ${sym}${worth !== null && held > 0n ? ` (sells for ${core(worth)})` : ""}`,
    "",
    ...(g ? [profitLine(g, usd)] : []),
    `✅ Profit taken: ${signed(real, (n) => `${amount(n)} CORE`)}${usd ? ` (${signed(real * usd, money)})` : ""}`,
  ].join("\n");
}

export interface Holding {
  info: {address: string; symbol: string; decimals: number};
  held: bigint;
  worth: bigint | null;
  pos: Position | null;
}
export function positionsText(hs: Holding[], bal: bigint, usd: number | null, name = ""): string {
  const total = hs.reduce((a, h) => a + (h.worth ?? 0n), bal);
  const lines = [`📊 <b>Your positions</b>${name ? ` · ${name}` : ""}`, `Total: <b>${core(total)}</b>${usdOf(usd ? n18(total) * usd : null)}`, `💵 Free: ${core(bal)}`, ""];
  if (!hs.length) lines.push("No tokens yet. Paste a token address to buy one.");
  for (const h of hs) {
    const g = profit(h.pos, h.worth, h.held);
    lines.push(`<b>${esc(h.info.symbol.slice(0, 16))}</b>: ${amount(n18(h.held, h.info.decimals))}${h.worth !== null ? ` → ${core(h.worth)}${usdOf(usd ? n18(h.worth) * usd : null)}` : ""}`);
    if (g) lines.push(`   ${profitLine(g, usd)}`);
  }
  return lines.join("\n");
}
export const positionsButtons = (hs: Holding[], slip: number, w: number): Markup => ({
  inline_keyboard: [
    ...hs.map((h) => {
      const s: State = {token: h.info.address, side: "b", amt: "", slip, w};
      return [{text: `🟢 Buy ${h.info.symbol.slice(0, 12)}`, callback_data: pack("o", s)}, {text: `🔴 Sell ${h.info.symbol.slice(0, 12)}`, callback_data: pack("o", {...s, side: "s"})}];
    }),
    [{text: "🔄 Refresh", callback_data: "t:pos"}, BACK, MENU_BTN],
  ],
});

/** What can be sent out: CORE, or a token. */
export interface Coin {
  /** "" = CORE. */
  token: string;
  symbol: string;
  decimals: number;
  /** Most that can be sent now. */
  max: bigint;
}
export const CORE_COIN = {token: "", symbol: "CORE", decimals: 18};
const symOf = (c: Pick<Coin, "symbol">) => esc(c.symbol.slice(0, 16));
/** Every digit, for a screen where somebody agrees to an exact amount: "1,150,000.5". */
export const exact = (v: bigint, decimals: number) => {
  const [a, b] = formatUnits(v, decimals).split(".");
  return a.replace(/\B(?=(\d{3})+$)/g, ",") + (b ? `.${b}` : "");
};
/** "1,500.5", "1500.5 ROADSTER" or "30%" of `max`. Null when it isn't an amount this coin can have. */
export function typedAmount(text: string, c: Coin): bigint | null {
  const v = text.trim().replace(/,/g, "");
  const part = /^(\d{1,3}(?:\.\d{1,2})?)\s*%$/.exec(v);
  if (part) return Number(part[1]) > 0 && Number(part[1]) <= 100 ? (c.max * BigInt(Math.round(Number(part[1]) * 100))) / 10_000n : null;
  const m = /^(\d{1,40})(?:\.(\d{1,40}))?(?:\s*\$?(\S+))?$/.exec(v);
  if (!m || (m[2] ?? "").length > c.decimals || (m[3] && m[3].toLowerCase() !== c.symbol.toLowerCase().replace(/^\$/, ""))) return null;
  const n = parseUnits(`${m[1]}.${m[2] ?? "0"}`, c.decimals);
  return n > 0n ? n : null;
}
/** One question on a page, always with the step, what was picked before and what to tap next. The last step is the summary. */
export const stepText = (title: string, at: number, of: number, picked: string[], ask: string, ...more: string[]) => [`${title} · Step ${at} of ${of}`, ...picked.map((x) => `✅ ${x}`), "", `<b>${ask}</b>`, ...more].join("\n");
export const pickText = (from = "") => stepText(`📤 <b>Withdraw${from ? ` from ${from}` : ""}</b>`, 1, 3, [], "What do you want to send?", "👇 Tap CORE, or 🪙 My tokens to pick a token.");
/** CORE or a token. */
export const pickButtons = (core: string, coreGo: string, tokensGo: string, cancel = "t:menu"): Markup => ({
  inline_keyboard: [[{text: `CORE · ${core}`, callback_data: coreGo}], [{text: "🪙 My tokens", callback_data: tokensGo}], [BACK, {text: "Cancel", callback_data: cancel}]],
});
/** Tokens on one page of "My tokens". */
export const PER_PAGE = 8;
export const tokensText = (where: string, n: number, hidden: number) =>
  [
    `🪙 <b>My tokens</b> · ${where}`,
    n ? `${n} token${n === 1 ? "" : "s"}. Tap the one you want to send.` : "I found no tokens here.",
    "",
    "Don't see a token? Send me its <b>address</b>.",
    ...(hidden ? ["", `⚠️ ${hidden} left out: ${hidden === 1 ? "its name is" : "their names are"} a link or an offer, like scam airdrops use.`] : []),
  ].join("\n");
/** `pick` + the token's address, `turn` + the page number: what the buttons send. */
export function tokensButtons(held: {token: string; symbol: string; decimals: number; n: bigint}[], page: number, pick: (t: string) => string, turn: (p: number) => string): Markup {
  const pages = Math.max(1, Math.ceil(held.length / PER_PAGE));
  const at = Math.min(Math.max(0, page), pages - 1);
  // Two tokens with one name (one may be a fake): the end of the address tells them apart.
  const twice = (s: string) => held.filter((h) => h.symbol.toLowerCase() === s.toLowerCase()).length > 1;
  return {
    inline_keyboard: [
      ...held.slice(at * PER_PAGE, (at + 1) * PER_PAGE).map((h) => [{text: `${h.symbol.slice(0, 16)}${twice(h.symbol) ? ` (…${h.token.slice(-4)})` : ""} · ${amount(n18(h.n, h.decimals))}`, callback_data: pick(h.token.slice(2))}]),
      ...(pages > 1 ? [[{text: "◀️", callback_data: turn((at + pages - 1) % pages)}, {text: `${at + 1} / ${pages}`, callback_data: turn(at)}, {text: "▶️", callback_data: turn((at + 1) % pages)}]] : []),
      [BACK, {text: "Cancel", callback_data: "t:menu"}],
    ],
  };
}
/** Asks for an address and opens the keyboard. */
export const PASTE = "📋 Paste the wallet address here and send it. It must be on the <b>Core</b> network and starts with 0x.";
export const PASTE_REPLY = {force_reply: true, input_field_placeholder: "0x…"};
export const pasteBtn = (data: string): Btn => ({text: "📋 Paste a wallet address", callback_data: data});
const some = (c: Coin, v: bigint) => `${amount(n18(v, c.decimals))} ${c.symbol.slice(0, 16)}`;
const sending = (c: Coin, from: string) => [`Send: ${symOf(c)}${c.token ? ` <code>${c.token}</code>` : ""}`, ...(from ? [`From: ${from} with ${esc(some(c, c.max))}`] : [])];
export const howText = (c: Coin, from = "") =>
  stepText(`📤 <b>Withdraw ${symOf(c)}</b>`, 2, 3, sending(c, from), "How much?", ...(from ? [] : [`You can send up to ${esc(some(c, c.max))}.`]), "👇 Tap a part, or ✏️ Custom for your own amount.");
export const howButtons = (c: Coin): Markup => ({
  inline_keyboard: [...[25, 50, 100].map((v) => [{text: `${v === 100 ? "Max" : `${v}%`} · ${some(c, (c.max * BigInt(v)) / 100n)}`, callback_data: `t:wa:${v}`}]), [{text: "✏️ Custom amount", callback_data: "t:wx"}], [BACK, {text: "Cancel", callback_data: "t:menu"}]],
});
export const whereText = (c: Coin, a: bigint, own: boolean, from = "") =>
  stepText(`📤 <b>Withdraw ${symOf(c)}</b>`, 3, 3, [...sending(c, from), `Amount: ${esc(some(c, a))}`], "Where should it go?", `👇 Paste any wallet address (Core network)${own ? ", or pick one of your own wallets" : ""}.`, "", "After this I show you a summary. Nothing is sent before you say yes.");
export const confirmText = (c: Coin, a: bigint, to: string, from = "") => `📤 <b>Send ${exact(a, c.decimals)} ${symOf(c)}?</b>\n${from ? `From: <b>${from}</b>\n` : ""}${c.token ? `Token: <code>${c.token}</code>\n` : ""}To: <code>${to}</code>\n\n👀 Check the address. This can't be undone.\n\n👇 Last step: tap <b>✅ Yes, send it</b>.`;
export {short};
