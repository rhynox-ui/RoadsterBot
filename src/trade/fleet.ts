// My fleet: one person drives many of their own wallets. They tick wallets, see one summary, and say yes once.
//
// An order (job) is saved with one line per wallet before anything is sent. Each line makes at most one trade: its
// record is "f:<job>:<wallet>", and that name can exist only once. So the order can be cut off anywhere, and the
// every-minute job goes on with the rest without buying or sending twice.
import {formatUnits, isAddress as isRealAddress, parseAbi, parseEther, parseUnits, type PublicClient} from "viem";
import {core as coreChain, erc20Abi, isAddress} from "../chain";
import {getMeta, setMeta} from "../db";
import {amount, esc, money, short} from "../format";
import {ensureToken} from "../market";
import {PAIR_OFF, pairOff, claimTap, feeBps, getReady, maxSend, mayRetry, noMarket, openTrade, payFee, payRef, place, plainError, quote, quoteInOrder, settle, tokenAbi, transferGas, TRIES, wasReverted, withdraw, withdrawToken, withLock, type Order} from "./engine";
import {tokenInfo} from "./info";
import {tickerIn, tokenIn, type Ref} from "./route";
import {edit, show, usdNow, type Deps} from "./screen";
import {addWallets, clearPending, getPending, getUser, MAX_WALLETS, setPending, tradeOn, ensureTradeTables, TradeError, walletsOf, type Pending, type Trade, type TradeUser} from "./store";
import {tokensOf} from "./found";
import {visit} from "./nav";
import * as ui from "./ui";

type Hex = `0x${string}`;
type Wallet = {n: number; address: Hex};
type Answer = (text?: string) => Promise<unknown>;
/* eslint-disable @typescript-eslint/no-explicit-any */

/** Wallets that trade at the same moment. The next ones start with a fresh price. */
const AT_ONCE = 5;
/** CORE a buy leaves in each wallet for network fees (the same as for a single buy). */
const BUY_SPARE = parseEther("0.1");
/** An order that couldn't finish by then stops: what hasn't started is not started any more. */
const GIVE_UP_MS = 15 * 60_000;
const CONFIRM_MS = 10 * 60_000;

export interface Plan {
  /** send: from every wallet to one address. share: from the mother wallet to the others, CORE or a token. */
  kind: "buy" | "sell" | "send" | "share";
  /** "" = CORE. */
  token: string;
  symbol: string;
  decimals: number;
  slip: number;
  /** send: where to. */
  to: string;
  /** share: the mother wallet. */
  from: number;
  /** One per wallet (share: the wallet that gets it). "20" = that much, "50%" = part of what the wallet has. */
  items: {n: number; amt: string}[];
  /** share: split equally, and the mother wallet keeps one part itself. */
  even?: boolean;
  /** buy, sell: the worst price this order may go down to, as [gets, for]. Past it the rest stops. */
  floor?: [string, string];
  /** Said again under the result, for orders without a summary before. */
  note?: string;
}
interface Job {
  id: string;
  user_id: string;
  plan: string;
  state: "open" | "done";
  told: number;
  message_id: number | null;
  created_at: number;
}
interface Item {
  n: number;
  amt: string;
  state: "wait" | "sent" | "ok" | "failed";
  note: string;
}

/** The mother wallet unless the person picks another one for this order. */
export const MOTHER = 1;
const FLEET_BTN = {text: "🚗 My fleet", callback_data: "t:f"};
const say = (d: Deps, u: TradeUser, text: string, rows: any[][] = [[ui.STEP_BACK, FLEET_BTN, ui.MENU_BTN]]) => d.tg.send(u.user_id, text, {reply_markup: {inline_keyboard: rows}});
export const count = (n: number) => `${n} wallet${n === 1 ? "" : "s"}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const symOf = (s: string) => esc(s.slice(0, 16));

/** [1, 2, 3, 7] → "1–3, 7" */
export function ranges(ns: number[]): string {
  const out: string[] = [];
  const s = [...ns].sort((a, b) => a - b);
  for (let i = 0; i < s.length; ) {
    let j = i;
    while (s[j + 1] === s[j] + 1) j++;
    out.push(j - i > 1 ? `${s[i]}–${s[j]}` : s.slice(i, j + 1).join(", "));
    i = j + 1;
  }
  return out.join(", ");
}

/**
 * What somebody typed for several wallets. "20" or "50%" = the same for each. "1=20 2=15 3-6=10" = its own amount for
 * the wallets named. Null when it can't be read, so nothing is ever guessed.
 */
export function readEach(text: string): {all: string} | {each: {n: number; amt: string}[]} | null {
  const num = (s: string) => {
    const v = s.replace(/^0+(?=\d)/, "");
    if (!(parseFloat(v) > 0)) return null;
    return v.endsWith("%") && Number(v.slice(0, -1)) > 100 ? null : v;
  };
  const one = /^(\d{1,3}(?:,\d{3})+|\d{1,30})(\.\d{1,18})?\s*(%?)(?:\s*core)?$/i.exec(text.trim());
  if (one) {
    const v = num(`${one[1].replace(/,/g, "")}${one[2] ?? ""}${one[3]}`);
    return v ? {all: v} : null;
  }
  const each = new Map<number, string>();
  let bad = false;
  const rest = text.replace(/(?<![\d.])(\d{1,2})(?:\s*[-–]\s*(\d{1,2}))?\s*[=:]\s*(\d{1,30}(?:\.\d{1,18})?%?)(?![\d.%])/g, (_, a: string, b: string | undefined, v: string) => {
    const amt = num(v);
    const [from, to] = [Number(a), Number(b ?? a)];
    if (!amt || from < 1 || to < from) bad = true;
    for (let n = from; n <= to && amt; n++) {
      if (each.has(n)) bad = true; // named twice: which one did they mean?
      each.set(n, amt);
    }
    return " ";
  });
  if (bad || !each.size || !/^[\s,;]*$/.test(rest)) return null;
  return {each: [...each].map(([n, amt]) => ({n, amt})).sort((a, b) => a.n - b.n)};
}

const ethAbi = parseAbi(["function getEthBalance(address) view returns (uint256)"]);
/** CORE in many wallets with one question. */
export async function coreIn(client: PublicClient, ws: Pick<Wallet, "address">[]): Promise<bigint[]> {
  if (!ws.length) return [];
  const address = coreChain.contracts!.multicall3!.address;
  const r = ws.length > 1 ? await client.multicall({contracts: ws.map((w) => ({address, abi: ethAbi, functionName: "getEthBalance" as const, args: [w.address] as const})), allowFailure: true}).catch(() => []) : [];
  return Promise.all(ws.map((w, i) => (r[i]?.status === "success" ? (r[i].result as bigint) : client.getBalance({address: w.address}))));
}
async function tokensIn(client: PublicClient, token: string, ws: Wallet[]): Promise<bigint[]> {
  if (!ws.length) return [];
  const r = await client.multicall({contracts: ws.map((w) => ({address: token as Hex, abi: tokenAbi, functionName: "balanceOf" as const, args: [w.address] as const})), allowFailure: false});
  return r as bigint[];
}

/* ---------- the wallets that are ticked ---------- */

async function ticked(d: Deps, u: TradeUser): Promise<{all: Wallet[]; on: Wallet[]}> {
  const [all, sel] = await Promise.all([walletsOf(d.db, u.user_id), d.db.prepare("SELECT n FROM fleet_sel WHERE user_id = ?").bind(u.user_id).all<{n: number}>()]);
  const s = new Set((sel.results ?? []).map((r) => r.n));
  return {all, on: all.filter((w) => s.has(w.n))};
}

const backKey = (u: TradeUser) => `fleetback:${u.user_id}`;

export async function fleetHome(d: Deps, u: TradeUser, on?: any) {
  await visit(d.db, u.user_id, "t:f");
  const [{all, on: sel}, usd, back] = await Promise.all([ticked(d, u), usdNow(d), getMeta(d.db, backKey(u))]);
  const bal = await coreIn(d.client, all);
  const s = new Set(sel.map((w) => w.n));
  const sum = (f: (w: Wallet) => boolean) => all.reduce((a, w, i) => (f(w) ? a + bal[i] : a), 0n);
  const usdOf = (v: bigint) => (usd && v > 0n ? ` ≈ ${money(ui.n18(v) * usd)}` : "");
  const picked = sum((w) => s.has(w.n));
  const text = [
    "🚗 <b>My fleet</b>",
    "Many cars, one driver. Tick wallets, then buy, sell or withdraw with all of them at once.",
    "",
    ...all.map((w, i) => `${s.has(w.n) ? "✅" : "▫️"} <b>${w.n}</b> · ${ui.core(bal[i])} · <code>${short(w.address)}</code>`),
    "",
    `All: <b>${ui.core(sum(() => true))}</b>${usdOf(sum(() => true))}`,
    s.size ? `Ticked: <b>${count(s.size)}</b> with ${ui.core(picked)}${usdOf(picked)}` : "Ticked: none yet",
  ].join("\n");
  const card = back && (d.now ?? Date.now()) - back.ts < CONFIRM_MS ? ui.unpack(back.value) : null;
  const more = [5, 10, MAX_WALLETS].filter((n) => n > all.length);
  await show(d, u.user_id, on, text, {
    inline_keyboard: [
      ...ui.grid(all.map((w) => ({text: `${s.has(w.n) ? "✅ " : ""}${w.n}`, callback_data: `t:f${s.has(w.n) ? "-" : "+"}${w.n}`})), 5),
      [{text: "✅ Select all", callback_data: "t:f+all"}, {text: "✖️ Clear", callback_data: "t:f-all"}],
      ...(card ? [[{text: "↩️ Back to the order", callback_data: ui.pack("f", card.s)}]] : []),
      [{text: "🟢 Buy", callback_data: "t:fb"}, {text: "🔴 Sell", callback_data: "t:fv"}],
      [{text: "📤 Withdraw", callback_data: "t:fs"}, {text: "🔀 Distribute", callback_data: "t:fd"}],
      ...(more.length ? [more.map((n) => ({text: `➕ Make it ${n}`, callback_data: `t:ft${n}`}))] : []),
      [{text: "⚡ Auto buy", callback_data: "t:au"}, {text: "🔑 Export keys", callback_data: "t:kx:s"}],
      [{text: "🔄 Refresh", callback_data: "t:f"}, {text: "👛 Wallet", callback_data: "t:wal"}, ...(all.length > 1 ? [{text: "🗑 Delete", callback_data: s.size ? "t:ds" : "t:d"}] : [])],
      [ui.BACK, ui.MENU_BTN],
    ],
  });
}

/* ---------- buy and sell ---------- */

/** The order card for one token. Like the normal card, its buttons carry the whole choice. */
async function fleetCard(d: Deps, u: TradeUser, s: ui.State, on?: any) {
  const [info, {all, on: sel}, usd] = await Promise.all([tokenInfo(d, s.token), ticked(d, u), usdNow(d)]);
  if (!info) return void (await say(d, u, "I can't read a token at that address on Core. Check it and try again."));
  await visit(d.db, u.user_id, ui.pack("f", s));
  const [bal, held] = await Promise.all([coreIn(d.client, sel), tokensIn(d.client, s.token, sel)]);
  const sum = (v: bigint[]) => v.reduce((a, b) => a + b, 0n);
  const buy = s.side === "b";
  const sym = symOf(info.symbol);
  const usdOf = (v: bigint) => (usd && v > 0n ? ` ≈ ${money(ui.n18(v) * usd)}` : "");
  const total = buy && s.amt ? parseEther(s.amt) * BigInt(sel.length) : 0n;
  const size = buy ? (total * (10_000n - feeBps(d.env))) / 10_000n : (sum(held) * BigInt(s.amt || "0")) / 100n;
  const q = await quote(d, buy ? "buy" : "sell", s.token, size).catch(() => null);
  const lines = [
    `🚗 <b>${buy ? "BUY" : "SELL"} ${sym} with my fleet</b>`,
    `🪙 ${esc(info.name.slice(0, 40))}`,
    `<code>${info.address}</code>`,
    `💵 Price: ${info.priceUsd === null ? "n/a" : money(info.priceUsd)}${info.mcap === null ? "" : ` • Mcap: ${money(info.mcap)}`}`,
    "",
    sel.length ? `👛 ${count(sel.length)} ticked: ${ranges(sel.map((w) => w.n))}` : `👛 No wallet ticked yet (you have ${all.length})`,
    `💵 They hold: ${ui.core(sum(bal))} and ${amount(ui.n18(sum(held), info.decimals))} ${sym}`,
    `💳 Each wallet: ${s.amt ? (buy ? `${amount(Number(s.amt))} CORE` : `sells ${s.amt}% of what it has`) : "Not selected"}`,
  ];
  if (buy && total > 0n) lines.push(`🧮 Together: <b>${ui.core(total)}</b>${usdOf(total)}`);
  if (q) lines.push(buy ? `🎯 You get: ≈ ${amount(ui.n18(q.out, info.decimals))} ${sym}` : `💰 You get: ≈ ${ui.core((q.out * (10_000n - feeBps(d.env))) / 10_000n)}`);
  if (q && q.impact >= 0.05) lines.push(impactLine(q.impact));
  lines.push(`⚙️ Slippage: ${ui.pct(s.slip)} • Fee: ${ui.pct(Number(feeBps(d.env)))}`);
  const pick = (next: Partial<ui.State>, op = "f") => ui.pack(op, {...s, ...next});
  const amts = buy ? ["10", "20", "50", "100"] : ui.SELL_PARTS;
  const unit = buy ? " CORE" : "%";
  const markup: ui.Markup = {
    inline_keyboard: [
      [{text: buy ? "🟢 BUY ✓" : "🟢 BUY", callback_data: pick({side: "b", amt: buy ? s.amt : ""})}, {text: buy ? "🔴 SELL" : "🔴 SELL ✓", callback_data: pick({side: "s", amt: buy ? "" : s.amt})}],
      amts.map((v) => ({text: `${s.amt === v ? "✓ " : ""}${v}${buy ? "" : "%"}`, callback_data: pick({amt: v})})),
      [{text: s.amt && !amts.includes(s.amt) ? `✓ ${s.amt}${unit} ✏️` : "✏️ Custom", callback_data: pick({}, "i")}, {text: "🎛 Different per wallet", callback_data: pick({}, "k")}],
      [...ui.SLIPS.map((v) => ({text: `${s.slip === v ? "✓ " : ""}${ui.pct(v)}`, callback_data: pick({slip: v})})), {text: ui.SLIPS.includes(s.slip) ? "✏️" : `✓ ${ui.pct(s.slip)}`, callback_data: pick({}, "j")}],
      [{text: `🚗 Choose wallets (${sel.length} of ${all.length})`, callback_data: pick({}, "l")}],
      [{text: `${buy ? "🟢 BUY" : "🔴 SELL"} in ${count(sel.length)}`, callback_data: pick({}, "h")}],
      [{text: "🔄 Refresh", callback_data: pick({})}, ui.BACK, ui.MENU_BTN],
    ],
  };
  await show(d, u.user_id, on, lines.join("\n"), markup);
}
const impactLine = (i: number) => `⚠️ All together this moves the price by ${(i * 100).toFixed(0)}%, so the later wallets get a worse price.`;

export const openFleetCard = (d: Deps, u: TradeUser, token: string, side: "b" | "s") => fleetCard(d, u, {token, side, amt: "", slip: u.slippage, w: 1});

/** The letters of fleet buttons that carry a whole choice (see ui.pack). */
export const FLEET_OPS = "fhijkl";
export async function fleetOp(d: Deps, u: TradeUser, op: string, s: ui.State, on: any, answer: Answer) {
  const {on: sel} = await ticked(d, u);
  if (op === "h") {
    if (!sel.length) return void (await answer("Tick the wallets first: tap 🚗 Choose wallets."));
    if (!s.amt) return void (await answer("Pick an amount first."));
  }
  await answer();
  await clearPending(d.db, Number(u.user_id));
  const ask = async (t: "fleetamt" | "fleetslip" | "fleeteach", text: string) => {
    await setPending(d.db, Number(u.user_id), {t, state: ui.pack("f", s)}, d.now);
    await d.tg.send(u.user_id, text, {reply_markup: ui.backOnly});
  };
  if (op === "l") {
    await setMeta(d.db, backKey(u), ui.pack("f", s), d.now);
    return fleetHome(d, u, on);
  }
  if (op === "i") return ask("fleetamt", s.side === "b" ? "Send how much <b>CORE</b> each wallet spends, like <b>15</b>." : "Send how much each wallet sells in %, like <b>30</b>.");
  if (op === "j") return ask("fleetslip", "Send your slippage in %, like <b>3</b>.");
  if (op === "k") return ask("fleeteach", eachHelp(s.side === "b" ? "CORE to spend" : "part to sell", s.side === "b" ? "" : "%"));
  if (op === "h") return confirm(d, u, {...(await tokenPlan(d, s)), items: sel.map((w) => ({n: w.n, amt: s.side === "b" ? s.amt : `${s.amt}%`}))});
  return fleetCard(d, u, s, on);
}
const eachHelp = (what: string, unit = "") => `Send each wallet with its own ${what}, like this:\n\n<code>1=20${unit} 2=15${unit} 3-6=10${unit}</code>\n\nThat is 20${unit} for wallet 1, 15${unit} for wallet 2 and 10${unit} for wallets 3 to 6. Only the wallets you write take part.`;

async function tokenPlan(d: Deps, s: ui.State): Promise<Omit<Plan, "items">> {
  const t = await ensureToken(d.db, d.client, s.token);
  return {kind: s.side === "b" ? "buy" : "sell", token: s.token, symbol: t?.symbol || "TOKEN", decimals: t?.decimals ?? 18, slip: s.slip, to: "", from: 0};
}

/* ---------- send and distribute ---------- */

const NEXT_ALL = "✅ Select all";
/** "from" and "to" pages: the wallets as numbers to tick. `op`: what a tap sends, before "+2" and with `t` after it. */
const tickRows = (all: Wallet[], s: Set<number>, op: string, t = "") => [
  ...ui.grid(all.map((w) => ({text: `${s.has(w.n) ? "✅ " : ""}${w.n}`, callback_data: `${op}${s.has(w.n) ? "-" : "+"}${w.n}${t}`})), 5),
  [{text: NEXT_ALL, callback_data: `${op}+all${t}`}, {text: "✖️ Clear", callback_data: `${op}-all${t}`}],
];
const CANCEL = {text: "Cancel", callback_data: "t:f"};

const QUIT = {text: "Cancel", callback_data: "t:menu"};

/** Withdraw, 1: from which wallets. The first page of 📤 Withdraw for everybody with more than one. */
export async function askFrom(d: Deps, u: TradeUser, on?: any) {
  const x = await outNow(d, u, "");
  if (!x) return;
  await visit(d.db, u.user_id, "t:fs");
  // A token pasted here is the one to withdraw. Without this, auto buy would buy it.
  await setPending(d.db, Number(u.user_id), {t: "fleetcoin"}, d.now);
  const n = x.sel.length;
  const text = ui.stepText("📤 <b>Withdraw</b>", 1, 4, [], "Select wallets", "Which wallets do you want to send from? Tap one, tap several, or ✅ Select all.", "", n ? `Selected: <b>${count(n)}</b> (${ranges(x.sel.map((w) => w.n))}) with ${x.shown(x.sum)}` : "Selected: none yet", n ? "👇 All good? Tap <b>➡️ Next</b>." : "👇 Select at least one, then tap <b>➡️ Next</b>.");
  await show(d, u.user_id, on, text, {inline_keyboard: [...tickRows(x.all, new Set(x.sel.map((w) => w.n)), "t:fo"), [{text: "➡️ Next: CORE or token", callback_data: "t:foc"}], [ui.BACK, QUIT]]});
}

/** Withdraw, 2: CORE, or one of the tokens. */
async function askCoin(d: Deps, u: TradeUser, on?: any) {
  const x = await outNow(d, u, "");
  if (!x) return;
  if (!x.sel.length) return askFrom(d, u, on);
  await visit(d.db, u.user_id, "t:foc");
  await setPending(d.db, Number(u.user_id), {t: "fleetcoin"}, d.now);
  const markup = ui.pickButtons(amount(ui.n18(x.sum)), "t:fn:core", "t:fl:0");
  await show(d, u.user_id, on, ui.stepText("📤 <b>Withdraw</b>", 2, 4, [`From: ${count(x.sel.length)} (${ranges(x.sel.map((w) => w.n))})`], "CORE or a token?", "👇 Tap what you want to send."), markup);
}
/** 2b: every token in the ticked wallets, added up. */
async function askToken(d: Deps, u: TradeUser, sel: Wallet[], page: number, on: any) {
  if (!page) await d.tg.call("sendChatAction", {chat_id: u.user_id, action: "typing"});
  const {held, hidden} = await tokensOf(d, u, sel.map((w) => w.address), !page);
  await visit(d.db, u.user_id, `t:fl:${page}`);
  await setPending(d.db, Number(u.user_id), {t: "fleetcoin"}, d.now);
  await show(d, u.user_id, on, ui.tokensText(count(sel.length), held.length, hidden), ui.tokensButtons(held, page, (t) => `t:fn:${t}`, (p) => `t:fl:${p}`));
}
/** What was picked so far. `amt` ("" = not yet) is read by readEach. */
interface Out {
  token: string;
  amt: string;
}
const outKey = (u: TradeUser) => `fleetout:${u.user_id}`;
async function getOut(d: Deps, u: TradeUser): Promise<Out | null> {
  const m = await getMeta(d.db, outKey(u));
  return m && (d.now ?? Date.now()) - m.ts < CONFIRM_MS ? (JSON.parse(m.value) as Out) : null;
}
const setOut = (d: Deps, u: TradeUser, o: Out) => setMeta(d.db, outKey(u), JSON.stringify(o), d.now);
/** The coin, the wallets, the ticked ones and what these can send together. */
async function outNow(d: Deps, u: TradeUser, token: string) {
  const [c, {all, on: sel}] = await Promise.all([coinOf(d, token), ticked(d, u)]);
  if (!c) return void (await say(d, u, "I can't read a token at that address on Core. Check it and try again."));
  const [held, gas] = await Promise.all([token ? tokensIn(d.client, token, sel) : coreIn(d.client, sel), token ? 0n : transferGas(d.client).then(sendGas)]);
  const sum = held.reduce((a, v) => (v > gas ? a + v - gas : a), 0n);
  const sym = symOf(c.symbol);
  const shown = (v: bigint) => (token ? `${amount(ui.n18(v, c.decimals))} ${sym}` : ui.core(v));
  return {c, all, sel, sum, sym, shown, title: `📤 <b>Withdraw ${sym}</b>`, from: `From: ${count(sel.length)} (${ranges(sel.map((w) => w.n))}) with ${shown(sum)}`};
}
const amtLabel = (amt: string, sym: string) => {
  const v = readEach(amt);
  return !v ? "" : "each" in v ? "different for each wallet" : v.all === "100%" ? "Max from each wallet" : v.all.endsWith("%") ? `${v.all} from each wallet` : `${v.all} ${sym} from each wallet`;
};

/** Withdraw, 3: how much from each. */
async function askHow(d: Deps, u: TradeUser, token: string, on?: any) {
  const x = await outNow(d, u, token);
  if (!x) return;
  if (!x.sel.length) return askFrom(d, u, on);
  await visit(d.db, u.user_id, `t:fn:${token ? token.slice(2) : "core"}`);
  await setOut(d, u, {token, amt: ""});
  await setPending(d.db, Number(u.user_id), {t: "fleetsend", token, to: ""}, d.now);
  const text = ui.stepText(x.title, 3, 4, [x.from, `Send: ${x.sym}${token ? ` <code>${token}</code>` : ""}`], "How much from each wallet?", "👇 Tap a part. The number beside it is all wallets together.", "Or tap ✏️ Custom for your own amount.");
  await show(d, u.user_id, on, text, {
    inline_keyboard: [...PARTS.map((v) => [{text: `${partName(v)} · ${x.shown((x.sum * BigInt(v)) / 100n)}`, callback_data: `t:fa${v}`}]), [{text: "✏️ Custom amount", callback_data: "t:fac"}], [ui.BACK, QUIT]],
  });
}

/** Withdraw, 4: where to. */
async function askWhere(d: Deps, u: TradeUser, o: Out, on?: any) {
  const x = await outNow(d, u, o.token);
  if (!x) return;
  await visit(d.db, u.user_id, "t:fot");
  await setOut(d, u, o);
  await setPending(d.db, Number(u.user_id), {t: "fleetto", token: o.token}, d.now);
  const text = ui.stepText(x.title, 4, 4, [...(o.amt.includes("=") ? [] : [x.from]), `Send: ${x.sym}`, `Amount: ${amtLabel(o.amt, x.sym)}`], "Where should it go?", "👇 Paste any wallet address (Core network), or pick one of your own wallets to collect it there.", "", "After this I show you a summary. Nothing is sent before you say yes.");
  await show(d, u.user_id, on, text, {inline_keyboard: [[ui.pasteBtn("t:fp")], [{text: "👛 To one of my wallets", callback_data: "t:fow"}], [ui.BACK, QUIT]]});
}
/** 4b: which of their own wallets. */
async function askOwn(d: Deps, u: TradeUser, on: any) {
  const all = await walletsOf(d.db, u.user_id);
  await show(d, u.user_id, on, "📤 <b>Withdraw</b> · Step 4 of 4\n\n<b>Which of your wallets gets it?</b>\n👇 Tap one. The other ticked wallets send to it.", {
    inline_keyboard: [...ui.grid(all.map((w) => ({text: `➡️ ${w.n}`, callback_data: `t:fw${w.n}`})), 5), [{text: "⬅️ Back", callback_data: "t:fot"}, QUIT]],
  });
}

/** Everything is picked: the summary. */
async function sendTo(d: Deps, u: TradeUser, o: Out, to: string): Promise<unknown> {
  const [c, {on: sel}] = await Promise.all([coinOf(d, o.token), ticked(d, u)]);
  const v = o.amt ? readEach(o.amt) : null;
  if (!v) return askHow(d, u, o.token);
  if (!c) return say(d, u, "I can't read that token now. Please try again.");
  const items = "each" in v ? v.each : sel.map((w) => ({n: w.n, amt: v.all}));
  if (!items.length) return askFrom(d, u);
  return confirm(d, u, {kind: "send", token: c.token, symbol: c.symbol, decimals: c.decimals, slip: 0, to, from: 0, items});
}

/** The parts of what the mother wallet has that can be split equally. */
const PARTS = [25, 50, 100];
const partName = (v: number) => (v === 100 ? "Max" : `${v}%`);
/** Less CORE than this each isn't worth the network fee: what a full share leaves behind. */
const SHARE_MIN = parseEther("0.01");
interface Coin {
  /** "" = CORE. */
  token: string;
  symbol: string;
  decimals: number;
}
const coinOf = async (d: Deps, token: string): Promise<Coin | null> => {
  if (!token) return ui.CORE_COIN;
  const t = await ensureToken(d.db, d.client, token);
  return t ? {token, symbol: t.symbol || "TOKEN", decimals: t.decimals} : null;
};
/**
 * What each of `n` wallets gets from `pct` percent of `have`. Rounded down to six digits, so the parts never add up to
 * more than there is.
 */
function evenly(have: bigint, pct: number, n: number, decimals: number): bigint {
  const each = (have * BigInt(Math.round(pct * 100))) / 10_000n / BigInt(n);
  const unit = 10n ** BigInt(Math.max(0, decimals - 6));
  return each >= unit ? (each / unit) * unit : each;
}
/**
 * What the mother wallet has to split between `n` others, and what each gets of `pct` percent. `self`: the mother wallet
 * counts as one of them, so 40 CORE for 20 wallets is 2 for each, and the network fees come out of the 2 it keeps.
 * Without it, a few network fees more than needed stay behind, so "Max" still fits when fees move before the "Yes".
 */
async function splitOf(d: Deps, src: TradeUser, c: Coin, n: number, self: boolean) {
  if (c.token) {
    const [have] = await tokensIn(d.client, c.token, [{n: 1, address: src.address as Hex}]);
    return {have, each: (pct: number) => evenly(have, pct, n + (self ? 1 : 0), c.decimals)};
  }
  const [all, free] = await Promise.all([d.client.getBalance({address: src.address}), shareable(d, src, n + 1 + Math.ceil(n / 4))]);
  const most = evenly(free, 100, Math.max(1, n), 18);
  const each = (pct: number) => (self ? evenly(all, pct, n + 1, 18) : evenly(free, pct, n, 18));
  return {have: self ? all : free, each: (pct: number) => (each(pct) > most ? most : each(pct))};
}
/** The end of a Distribute button: which token. Nothing for CORE. */
const tail = (token: string) => (token ? `:${token.slice(2)}` : "");

/** What the pages of Distribute need. */
async function shareNow(d: Deps, u: TradeUser, from: number, token: string) {
  const [{all, on: sel}, c] = await Promise.all([ticked(d, u), coinOf(d, token)]);
  if (!c) return void (await say(d, u, "I can't read a token at that address on Core. Check it and try again."));
  const src = all.find((w) => w.n === from) ?? all[0];
  const s = new Set(sel.map((w) => w.n));
  const to = sel.filter((w) => w.n !== src.n);
  const self = s.has(src.n) && to.length > 0;
  const {have, each} = await splitOf(d, (await getUser(d.db, u.user_id, src.n))!, c, to.length, self);
  const sym = symOf(c.symbol);
  const shown = (v: bigint) => (token ? `${amount(ui.n18(v, c.decimals))} ${sym}` : ui.core(v));
  const who = self ? `<b>${count(to.length + 1)}</b> (${ranges([src.n, ...to.map((w) => w.n)])}), ${ui.walletName(src.n)} too` : `<b>${count(to.length)}</b> (${ranges(to.map((w) => w.n))}), not ${ui.walletName(src.n)}`;
  return {all, src, s, to, have, each, sym, shown, who, t: tail(token), title: `🔀 <b>Distribute ${sym}</b>`, picked: [`From: ${ui.walletName(src.n)} with ${shown(have)}`, `Between: ${who}`, `Share: ${sym}${token ? ` <code>${token}</code>` : ""}`]};
}

/** Distribute, 1: between which wallets, and from which one it comes. */
export async function askShare(d: Deps, u: TradeUser, from: number, on?: any) {
  const x = await shareNow(d, u, from, "");
  if (!x) return;
  const {all, src} = x;
  await visit(d.db, u.user_id, `t:fd${src.n}`);
  await setPending(d.db, Number(u.user_id), {t: "fleetcoin", from: src.n}, d.now);
  if (all.length < 2) return void (await show(d, u.user_id, on, "🔀 <b>Distribute</b>\n\nYou have only one wallet. Make more first, then share between them.\n👇 Tap how many you want.", {inline_keyboard: [[5, 10, MAX_WALLETS].map((n) => ({text: `➕ Make it ${n}`, callback_data: `t:ft${n}`})), [ui.BACK, CANCEL]]}));
  const at = all.findIndex((w) => w.n === src.n);
  const [prev, next] = [all.at(at - 1)!.n, all[(at + 1) % all.length].n];
  const text = ui.stepText("🔀 <b>Distribute</b>", 1, 3, [], "Select wallets", "Which wallets should share? Tap one, tap several, or ✅ Select all.", `It comes from the mother wallet: <b>${ui.walletName(src.n)}</b>. Use ◀️ ▶️ to take another one. Select it too if it should keep an equal part.`, "", x.to.length ? `Selected: ${x.who}` : "Selected: none yet", x.to.length ? "👇 All good? Tap <b>➡️ Next</b>." : "👇 Select at least one other wallet, then tap <b>➡️ Next</b>.");
  await show(d, u.user_id, on, text, {
    inline_keyboard: [
      ...tickRows(all, x.s, `t:fg${src.n}`),
      [{text: "◀️", callback_data: `t:fd${prev}`}, {text: `Mother: ${src.n}`, callback_data: `t:fd${src.n}`}, {text: "▶️", callback_data: `t:fd${next}`}],
      [{text: "➡️ Next: CORE or token", callback_data: `t:fu${src.n}`}],
      [ui.BACK, CANCEL],
    ],
  });
}

/** Distribute, 2: CORE or a token. */
async function askShareCoin(d: Deps, u: TradeUser, from: number, on?: any) {
  const x = await shareNow(d, u, from, "");
  if (!x) return;
  if (!x.to.length) return askShare(d, u, from, on);
  await visit(d.db, u.user_id, `t:fu${x.src.n}`);
  await setPending(d.db, Number(u.user_id), {t: "fleetcoin", from: x.src.n}, d.now);
  await show(d, u.user_id, on, ui.stepText("🔀 <b>Distribute</b>", 2, 3, [`From: ${ui.walletName(x.src.n)}`, `Between: ${x.who}`], "CORE or a token?", "👇 Tap what you want to share."), ui.pickButtons(amount(ui.n18(x.have)), `t:fh${x.src.n}`, `t:fm${x.src.n}:0`, "t:f"));
}

/** Distribute, 3: how much. The summary with "Yes" comes after that. */
async function askShareHow(d: Deps, u: TradeUser, from: number, token: string, on?: any) {
  const x = await shareNow(d, u, from, token);
  if (!x) return;
  if (!x.to.length) return askShare(d, u, from, on);
  await setPending(d.db, Number(u.user_id), {t: "fleetshare", from: x.src.n, token}, d.now);
  await visit(d.db, u.user_id, `t:fh${x.src.n}${x.t}`);
  const enough = x.each(100) >= (token ? 1n : SHARE_MIN);
  const more = enough
    ? ["👇 Tap a part. It is split equally, and the number is what each wallet gets.", "Or tap ✏️ Custom for your own amount.", "", "After this I show you a summary. Nothing is sent before you say yes."]
    : [`${ui.walletName(x.src.n)} has too little ${x.sym} to share. Send ${x.sym} to it first, or go ⬅️ Back and take another mother wallet.`];
  await show(d, u.user_id, on, ui.stepText(x.title, 3, 3, x.picked, "How much?", ...more), {
    inline_keyboard: [
      ...(enough ? [...PARTS.map((v) => [{text: `⚖️ ${partName(v)} equal · ${x.shown(x.each(v))} each`, callback_data: `t:fe${v}:${x.src.n}${x.t}`}]), [{text: "✏️ Custom amount", callback_data: `t:fx${x.src.n}${x.t}`}]] : []),
      [ui.BACK, CANCEL],
    ],
  });
}

/** Every token in the mother wallet, to pick the one to distribute. */
async function askShareToken(d: Deps, u: TradeUser, from: number, page: number, on: any) {
  const src = await getUser(d.db, u.user_id, from);
  if (!src) return void (await say(d, u, "I can't find the mother wallet. Start again from 🚗 My fleet."));
  if (!page) await d.tg.call("sendChatAction", {chat_id: u.user_id, action: "typing"});
  const {held, hidden} = await tokensOf(d, u, [src.address], !page);
  await visit(d.db, u.user_id, `t:fm${from}:${page}`);
  await setPending(d.db, Number(u.user_id), {t: "fleetcoin", from}, d.now);
  await show(d, u.user_id, on, ui.tokensText(ui.walletName(from), held.length, hidden), ui.tokensButtons(held, page, (t) => `t:fh${from}:${t}`, (p) => `t:fm${from}:${p}`));
}

/** "✏️ Custom": an amount for each, a part to split, or a different amount for each. */
async function askShareCustom(d: Deps, u: TradeUser, from: number, token: string, to: Wallet[]) {
  const c = await coinOf(d, token);
  await setPending(d.db, Number(u.user_id), {t: "fleetshare", from, token}, d.now);
  await say(d, u, `✏️ <b>How much ${symOf(c?.symbol ?? "TOKEN")}?</b>\nFrom ${ui.walletName(from)} to ${count(to.length)} (${ranges(to.map((w) => w.n))})\n👇 Type it and send it to me:\n\n• The same for each: <b>9</b>\n• A part of ${ui.walletName(from)}, split equally: <b>30%</b>\n• Different amounts: <code>${to[0].n}=20${to[1] ? ` ${to[1].n}=15` : ""}</code>`, [[ui.STEP_BACK, {text: "Cancel", callback_data: "t:f"}]]);
}

/** `pct` percent of what the mother wallet has, split equally between the ticked ones (also the mother wallet, when it is ticked). Then the summary. */
async function shareEvenly(d: Deps, u: TradeUser, from: number, token: string, pct: number, sel: Wallet[]) {
  const [src, c] = await Promise.all([getUser(d.db, u.user_id, from), coinOf(d, token)]);
  if (!src || !c) return say(d, u, "I can't find that wallet or token now. Start again from 🚗 My fleet.");
  const to = sel.filter((w) => w.n !== from);
  if (!to.length) return askShare(d, u, from);
  const self = to.length < sel.length;
  const each = (await splitOf(d, src, c, to.length, self)).each(pct);
  if (each <= 0n) return say(d, u, `${ui.walletName(from)} has no ${symOf(c.symbol)} to share. Send some to it first.`);
  return sharePlan(d, u, from, c, to.map((w) => ({n: w.n, amt: formatUnits(each, c.decimals)})), self);
}

/* ---------- one summary, one yes ---------- */

/** Digits after the point of the amounts in a plan: buying is counted in CORE. */
const digits = (p: Pick<Plan, "kind" | "decimals">) => (p.kind === "buy" ? 18 : p.decimals);
const readable = (p: Pick<Plan, "kind" | "decimals">, amt: string) => parseUnits(amt, digits(p));
/** What one wallet will use of what it has. */
const part = (p: Pick<Plan, "kind" | "decimals">, amt: string, have: bigint) => (amt.endsWith("%") ? (have * BigInt(Math.round(Number(amt.slice(0, -1)) * 100))) / 10_000n : readable(p, amt));

/** Network fee kept for one CORE transfer, from what a token transfer may cost (60,000 of 250,000 gas). */
const sendGas = (tokenGas: bigint) => (tokenGas * 6n) / 25n;
/** CORE the mother wallet can give away in `n` transfers. */
async function shareable(d: Deps, src: TradeUser, n: number): Promise<bigint> {
  const [bal, gas] = await Promise.all([d.client.getBalance({address: src.address}), transferGas(d.client)]);
  const left = bal - sendGas(gas) * BigInt(n);
  return left > 0n ? left : 0n;
}

/** An auto buy that moves the price more than this asks first. */
const AUTO_IMPACT = 0.25;

/**
 * Leaves out wallets that can't take part and says which, then asks once. With `auto` (auto.ts) it runs at once, unless
 * something is odd: then it asks and says why.
 */
export async function confirm(d: Deps, u: TradeUser, p: Plan, auto?: {id: string; stop: string}) {
  let stop = auto?.stop ?? "";
  const all = await walletsOf(d.db, u.user_id);
  const by = new Map(all.map((w) => [w.n, w]));
  const missing = p.items.filter((i) => !by.has(i.n)).map((i) => i.n);
  if (missing.length) return void (await say(d, u, `You don't have wallet ${ranges(missing)}. You have ${count(all.length)}.`));
  if (p.items.some((i) => (i.amt.split(".")[1] ?? "").replace("%", "").length > digits(p))) return void (await say(d, u, `${symOf(p.symbol)} has only ${digits(p)} digits after the point. Send a shorter number.`));
  const sym = symOf(p.symbol);
  const n = (v: bigint) => `${ui.exact(v, p.decimals)} ${sym}`;
  const skipped: string[] = [];
  const skip = (ns: number[], why: string) => ns.length && skipped.push(`⚠️ Left out, ${why}: ${ranges(ns)}`);
  let total = 0n;
  const extra: string[] = [];

  if (p.kind === "share") {
    const src = await getUser(d.db, u.user_id, p.from);
    if (!src) return void (await say(d, u, "I can't find the mother wallet. Start again from 🚗 My fleet."));
    p = {...p, items: p.items.filter((i) => i.n !== p.from)};
    if (!p.items.length) return void (await say(d, u, `Tick the wallets that should get ${sym} first. The mother wallet doesn't count.`));
    if (p.items.some((i) => i.amt.endsWith("%"))) return void (await say(d, u, `Send an amount of ${sym} for each wallet, like <b>9</b>, not a part.`));
    total = p.items.reduce((a, i) => a + readable(p, i.amt), 0n);
    const core = await d.client.getBalance({address: src.address});
    let has = core;
    let most: bigint;
    if (p.token) {
      const to = p.items.map((i) => by.get(i.n)!);
      const [held, gas, theirs] = await Promise.all([tokensIn(d.client, p.token, [{n: p.from, address: src.address as Hex}]), transferGas(d.client), coreIn(d.client, to)]);
      most = has = held[0];
      // One transfer after another, and each one only starts with the most it may cost still there.
      const fees = gas + (gas * BigInt(p.items.length) * 2n) / 5n;
      if (core < fees) return void (await say(d, u, `${ui.walletName(p.from)} pays the network fee of each transfer and needs about <b>${amount(ui.n18(fees))} CORE</b> for that. It has ${ui.core(core)}. Add a little CORE, or pick fewer wallets.`));
      const dry = to.filter((_, k) => theirs[k] < gas).map((w) => w.n);
      if (dry.length) skipped.push(`💡 No CORE yet in: ${ranges(dry)}. They get the tokens, but need a little CORE to sell or send them later.`);
    } else most = await shareable(d, src, p.items.length);
    if (total > most) return void (await say(d, u, `That is ${n(total)} together. ${ui.walletName(p.from)} can share up to <b>${amount(ui.n18(most, p.decimals))} ${sym}</b>. Send a smaller number, or add ${sym} first.`));
    const left = `${amount(ui.n18(has - total, p.decimals))} ${sym}`;
    extra.push(p.token ? `👛 ${ui.walletName(p.from)} keeps: ${left}` : `👛 ${ui.walletName(p.from)} keeps: ${left}. The network fees are paid from this.`);
    // Its own part is counted too: "Together" is what was split.
    if (p.even) total += readable(p, p.items[0].amt);
  } else {
    const ws = p.items.map((i) => by.get(i.n)!);
    const [core, held, gas] = await Promise.all([coreIn(d.client, ws), p.token ? tokensIn(d.client, p.token, ws) : null, transferGas(d.client)]);
    const self = p.items.filter((_, k) => p.kind === "send" && ws[k].address.toLowerCase() === p.to.toLowerCase()).map((i) => i.n);
    const poor: number[] = [];
    const none: number[] = [];
    const noGas: number[] = [];
    const keep = p.items.filter((i, k) => {
      if (self.includes(i.n)) return false;
      if (p.kind === "buy") {
        const v = readable(p, i.amt);
        if (core[k] < v + BUY_SPARE) return void poor.push(i.n);
        total += v;
        return true;
      }
      // Sending CORE keeps back what maxSend keeps back.
      const have = held ? held[k] : core[k] > sendGas(gas) ? core[k] - sendGas(gas) : 0n;
      if (have <= 0n) return void none.push(i.n);
      if (held && core[k] < gas) return void noGas.push(i.n);
      const v = part(p, i.amt, have);
      if (v > have) return void poor.push(i.n);
      if (v <= 0n) return void none.push(i.n);
      total += v;
      return true;
    });
    skip(poor, p.kind === "buy" ? "not enough CORE (about 0.1 must stay for network fees)" : `not enough ${sym}`);
    skip(none, `no ${sym} in it`);
    skip(noGas, "no CORE for the network fee");
    skip(self, "it is the wallet that receives");
    p = {...p, items: keep};
    if (!keep.length) return void (await say(d, u, `None of these wallets can do this.\n\n${skipped.join("\n")}`));
    if (p.kind === "buy" || p.kind === "sell") {
      const net = 10_000n - feeBps(d.env);
      const q = await quote(d, p.kind, p.token, p.kind === "buy" ? (total * net) / 10_000n : total).catch(() => null);
      if (q) p.floor = floorOf(q.out, p.kind === "buy" ? (total * net) / 10_000n : total, q.impact, p.slip);
      if (q) extra.push(p.kind === "buy" ? `🎯 You get: ≈ ${amount(Number(formatUnits(q.out, p.decimals)))} ${sym}` : `💰 You get: ≈ ${ui.core((q.out * net) / 10_000n)}`);
      if (q && q.impact >= 0.05) extra.push(impactLine(q.impact));
      if (auto && !q) return void (await say(d, u, (await pairOff(d, p.token)) ? PAIR_OFF : `I found no market for ${sym} on Core, so I didn't buy it.`));
      if (q && q.impact > AUTO_IMPACT) stop ||= "This order moves the price a lot, so I ask this time.";
      extra.push(`⚙️ Slippage: ${ui.pct(p.slip)} • Fee: ${ui.pct(Number(feeBps(d.env)))}`, ui.MEV_LINE);
    }
  }

  if (auto && !stop) return run(d, u, auto.id, {...p, note: skipped.join("\n")});
  const same = new Set(p.items.map((i) => i.amt)).size === 1;
  const unit = p.kind === "buy" ? " CORE" : ` ${sym}`;
  const label = (a: string) => (a.endsWith("%") ? a : `${a}${unit}`);
  const groups = [...new Set(p.items.map((i) => i.amt))].map((a) => `• ${ranges(p.items.filter((i) => i.amt === a).map((i) => i.n))}: <b>${label(a)}</b> each`);
  const who = [...(p.even ? [p.from] : []), ...p.items.map((i) => i.n)];
  const c = count(who.length);
  const head = {buy: `🟢 <b>Buy ${sym} in ${c}?</b>`, sell: `🔴 <b>Sell ${sym} from ${c}?</b>`, send: `📤 <b>Send ${sym} from ${c}?</b>`, share: p.even ? `🔀 <b>Split ${sym} equally between ${c}?</b>` : `🔀 <b>Give ${sym} to ${c}?</b>`}[p.kind];
  const mine = all.find((w) => w.address.toLowerCase() === p.to.toLowerCase());
  const text = [
    ...(auto ? [`⚡ <b>Auto buy stopped.</b> ${stop}`, ""] : []),
    head,
    ...(p.token ? [`<code>${p.token}</code>`] : []),
    ...(p.kind === "share" ? [`From: <b>${ui.walletName(p.from)}</b>`] : []),
    ...(p.kind === "send" ? [`To: <code>${p.to}</code>${mine ? ` (your ${ui.walletName(mine.n)})` : ""}`] : []),
    "",
    ...(same ? [`👛 Wallets: ${ranges(who)}`, `💳 Each: <b>${label(p.items[0].amt)}</b>`] : groups.slice(0, MAX_WALLETS)),
    `🧮 Together: <b>${p.kind === "buy" ? `${ui.exact(total, 18)} CORE` : `${p.items.some((i) => i.amt.endsWith("%")) ? "≈ " : ""}${p.kind === "sell" ? `${amount(ui.n18(total, p.decimals))} ${sym}` : n(total)}`}</b>`,
    ...extra,
    ...(skipped.length ? ["", ...skipped] : []),
    ...(p.kind === "send" ? ["", "👀 Check the address. This can't be undone."] : []),
    ...(p.kind === "send" || p.kind === "share" ? ["", "👇 Last step: tap <b>✅ Yes, go</b> to send it."] : []),
  ].join("\n");
  const k = crypto.randomUUID().slice(0, 8);
  await clearPending(d.db, Number(u.user_id));
  await setMeta(d.db, `fleetgo:${u.user_id}`, JSON.stringify({k, plan: p}), d.now);
  await say(d, u, text, [[{text: "✅ Yes, go", callback_data: `t:fk:${k}`}, {text: "Cancel", callback_data: "t:f"}], [ui.STEP_BACK]]);
}

/* ---------- running an order ---------- */

export const openJob = (db: D1Database, user: string) => db.prepare("SELECT * FROM fleet_jobs WHERE user_id = ? AND state = 'open' LIMIT 1").bind(user).first<Job>();
/** The first try has the plain name, the next ones end in :2 and :3. */
const reqOf = (job: string, n: number, attempt = 1) => `f:${job}:${n}${attempt > 1 ? `:${attempt}` : ""}`;
const triesOf = async (d: Deps, job: string, n: number) => (await d.db.prepare("SELECT * FROM trades WHERE req = ?1 OR req LIKE ?1 || ':%' ORDER BY id").bind(reqOf(job, n)).all<Trade>()).results ?? [];
/** The newest try of one wallet. */
const tradeRow = async (d: Deps, job: string, n: number) => (await triesOf(d, job, n)).at(-1) ?? null;
/** How far the price may fall on its own while an order runs: 5%, or the slippage when that is more. */
const DRIFT = 500;
/** An order moves the price itself. Its last wallet gets about the average price less the whole move; the drift comes on top. */
const floorOf = (out: bigint, total: bigint, impact: number, slip: number): [string, string] => [String((((out * BigInt(Math.floor((1 - Math.min(1, impact)) * 10_000))) / 10_000n) * BigInt(10_000 - Math.max(DRIFT, slip))) / 10_000n), String(total)];
const VERB = {buy: "Buying", sell: "Selling", send: "Sending", share: "Sharing"};

/** The "Yes" button. The order is saved first, then it runs. */
async function start(d: Deps, u: TradeUser, k: string) {
  const row = await getMeta(d.db, `fleetgo:${u.user_id}`);
  const go = row ? (JSON.parse(row.value) as {k: string; plan: Plan}) : null;
  const now = d.now ?? Date.now();
  if (!go || go.k !== k || now - row!.ts > CONFIRM_MS) return void (await say(d, u, "That order is too old, or it was already sent. Start again from 🚗 My fleet."));
  if (await run(d, u, k, go.plan)) await d.db.prepare("DELETE FROM meta WHERE key = ?").bind(`fleetgo:${u.user_id}`).run();
}

/** Saves the order under its name and starts it. False when nothing was started. */
async function run(d: Deps, u: TradeUser, k: string, plan: Plan): Promise<boolean> {
  const now = d.now ?? Date.now();
  // A tap has about 30 seconds. What is left then, the every-minute job goes on with.
  const t0 = Date.now();
  // The last order may be taking its fees: a few seconds.
  for (let i = 0; i < 6 && ((await openJob(d.db, u.user_id)) || (await openTrade(d.db, u.user_id))); i++) await sleep(1500);
  if ((await openJob(d.db, u.user_id)) || (await openTrade(d.db, u.user_id))) {
    // The same message or tap twice: the first one is on it.
    if ((await openJob(d.db, u.user_id))?.id !== k) await say(d, u, "⏳ Your last order is still going through, so I didn't start this one. Try again in a moment.");
    return false;
  }
  const [made] = await d.db.batch([
    d.db.prepare("INSERT OR IGNORE INTO fleet_jobs (id, user_id, plan, created_at) VALUES (?, ?, ?, ?)").bind(k, u.user_id, JSON.stringify(plan), now),
    ...plan.items.map((i) => d.db.prepare("INSERT OR IGNORE INTO fleet_items (job, n, amt) SELECT id, ?, ? FROM fleet_jobs WHERE id = ?").bind(i.n, i.amt, k)),
  ]);
  if (!(made.meta?.changes ?? 0)) return false; // the same tap twice
  const m = await d.tg.call<{message_id: number}>("sendMessage", {chat_id: u.user_id, text: `⏳ ${VERB[plan.kind]}${plan.token ? ` ${plan.symbol.slice(0, 16)}` : ""}… 0 of ${plan.items.length} done`});
  if (m.result?.message_id) await d.db.prepare("UPDATE fleet_jobs SET message_id = ? WHERE id = ?").bind(m.result.message_id, k).run();
  await withLock(d.db, u.user_id, () => drive(d, k, t0 + (plan.kind === "sell" ? 7_000 : 13_000)), () => undefined, 45_000);
  return true;
}

const setItem = (d: Deps, job: string, n: number, state: Item["state"], note = "") => d.db.prepare("UPDATE fleet_items SET state = ?, note = ? WHERE job = ? AND n = ?").bind(state, note, job, n).run();

/** When a part failed: it waits for its next try, or it is over. */
async function failed(d: Deps, j: Job, n: number, again: boolean, note: string): Promise<void> {
  if (again && (await triesOf(d, j.id, n)).length < TRIES) await setItem(d, j.id, n, "wait");
  else await setItem(d, j.id, n, "failed", note);
}

/**
 * Buys or sells with a few wallets at once. Each trade moves the price for the next, so every wallet gets the price
 * that is left after the ones before it, and pays a little more gas than the one after it: a block takes them in that
 * order. All approvals come first, so no price is old by the time it is used.
 */
async function sendMarket(d: Deps, j: Job, p: Plan, next: Item[]): Promise<void> {
  const side = p.kind as "buy" | "sell";
  const lost = async (i: Item, req: string, e: unknown) => {
    console.log("fleet", p.kind, String((e as Error)?.message ?? e).slice(0, 200));
    // Only a record that never got a transaction. One that did is decided by the chain.
    await d.db.prepare("UPDATE trades SET status = 'failed' WHERE req = ? AND status = 'new'").bind(req).run();
    const t = await d.db.prepare("SELECT status FROM trades WHERE req = ?").bind(req).first<Trade>();
    if (t && t.status !== "failed") await setItem(d, j.id, i.n, "sent");
    else await failed(d, j, i.n, mayRetry(e), plainError(e));
  };
  const market = side === "sell" ? (await quote(d, "sell", p.token, p.floor ? BigInt(p.floor[1]) : 10n ** BigInt(p.decimals)).catch(() => null))?.to : undefined;
  const ready = (
    await Promise.all(
      next.map(async (i) => {
        const before = await triesOf(d, j.id, i.n);
        const attempt = before.length + 1;
        const req = reqOf(j.id, i.n, attempt);
        // Cut off right after it was sent: the chain decides, nothing new goes out.
        if (before.length && before.at(-1)!.status !== "failed") return void (await setItem(d, j.id, i.n, "sent"));
        try {
          const u = await getUser(d.db, j.user_id, i.n);
          if (!u) throw new Error("no wallet");
          if (!(await claimTap(d, req, j.user_id, i.n, side, j.id))) return void (await setItem(d, j.id, i.n, "sent"));
          const size = side === "buy" ? parseEther(i.amt) : part(p, i.amt, await d.client.readContract({address: p.token as Hex, abi: tokenAbi, functionName: "balanceOf", args: [u.address]}));
          const o: Order = {req, side, token: p.token, symbol: p.symbol, decimals: p.decimals, amount: size, slippage: p.slip, messageId: null, attempt};
          return {i, u, o, r: await getReady(d, u, o, market)};
        } catch (e) {
          return void (await lost(i, req, e));
        }
      }),
    )
  ).filter((x) => !!x);
  if (!ready.length) return;
  const qs = await quoteInOrder(d, side, p.token, ready.map((x) => x.r.amount), market);
  // No price for all of them one after another: the first goes alone, the others come after it with a new price.
  const alone = qs ? null : await quote(d, side, p.token, ready[0].r.amount, market).catch(() => null);
  // Each one reaches the network only after the one before it did.
  const gone: Promise<unknown>[] = [];
  ready.forEach(({i, u, o, r}, k) => {
    const after = gone[k - 1];
    const one = async () => {
      const q = qs ? qs[k] : k ? null : alone;
      if (!qs && k) return void (await d.db.prepare("DELETE FROM trades WHERE req = ? AND status = 'new'").bind(o.req).run());
      try {
        if (!q) throw market ? new Error("no price") : await noMarket(d, p.token);
        const least = p.floor ? (BigInt(p.floor[0]) * r.amount) / BigInt(p.floor[1]) : 0n;
        await place(d, u, {...o, least, lead: ready.length - 1 - k, after}, r, q);
        await setItem(d, j.id, i.n, "sent");
      } catch (e) {
        await lost(i, o.req, e);
      }
    };
    gone.push(one());
  });
  await Promise.all(gone);
}

/** Sends one wallet's part. Gives the trade when something went out. */
async function send(d: Deps, j: Job, p: Plan, i: Item, minNonce = 0): Promise<Trade | null> {
  const w = p.kind === "share" ? p.from : i.n;
  const req = reqOf(j.id, i.n);
  try {
    const u = await getUser(d.db, j.user_id, w);
    if (!u) throw new Error("no wallet");
    if (await claimTap(d, req, j.user_id, w, "withdraw", j.id)) {
      const base = {req, messageId: null, token: p.token, symbol: p.symbol, decimals: p.decimals};
      if (p.kind === "share") await (p.token ? withdrawToken : withdraw)(d, u, {...base, to: (await getUser(d.db, j.user_id, i.n))!.address, amount: readable(p, i.amt)}, minNonce);
      else {
        const have = p.token ? (await d.client.readContract({address: p.token as Hex, abi: tokenAbi, functionName: "balanceOf", args: [u.address]})) : await maxSend(d, u);
        const amount = part(p, i.amt, have);
        if (p.token) await withdrawToken(d, u, {...base, to: p.to, amount});
        else await withdraw(d, u, {...base, to: p.to, amount});
      }
    }
  } catch (e) {
    console.log("fleet", p.kind, String((e as Error)?.message ?? e).slice(0, 200));
    // Only a record that never got a transaction. One that did is decided by the chain.
    await d.db.prepare("UPDATE trades SET status = 'failed' WHERE req = ? AND status = 'new'").bind(req).run();
    if ((await tradeRow(d, j.id, i.n))?.status !== "sent") {
      await setItem(d, j.id, i.n, "failed", plainError(e));
      return null;
    }
  }
  await setItem(d, j.id, i.n, "sent");
  return tradeRow(d, j.id, i.n);
}

/** Reads from the chain how one wallet's part ended. False = no answer yet. */
async function check(d: Deps, j: Job, i: Item, waitMs: number): Promise<boolean> {
  const t = await tradeRow(d, j.id, i.n);
  if (!t) return false;
  const state = t.status === "sent" ? (await settle(d, t, waitMs)).state : t.status;
  if (state !== "done" && state !== "failed") return false;
  if (state === "done") await setItem(d, j.id, i.n, "ok");
  else if (t.side === "withdraw") await setItem(d, j.id, i.n, "failed", "The network turned it down.");
  // Turned down by the chain itself, so it can't happen any more: then it gets a new try with a new price.
  else await failed(d, j, i.n, await wasReverted(d.client, t.hash), "The price kept moving, so the network turned it down. Try again, or raise the slippage.");
  return true;
}

/**
 * Takes an order further, under the person's lock. New trades start only before `until` (real time). Every step can be
 * repeated: what was sent is looked up, never sent again. True once the order is over.
 */
export async function drive(d: Deps, id: string, until: number): Promise<boolean> {
  const j = await d.db.prepare("SELECT * FROM fleet_jobs WHERE id = ?").bind(id).first<Job>();
  if (!j || j.state !== "open") return true;
  const p = JSON.parse(j.plan) as Plan;
  const items = async () => (await d.db.prepare("SELECT n, amt, state, note FROM fleet_items WHERE job = ? ORDER BY n").bind(id).all<Item>()).results ?? [];
  // Cut off before its transaction was on record: nothing went out, so it may start again. An old run that is somehow
  // still alive can't send it as well: saving the transaction works for one of them only (see record() in engine.ts).
  await d.db.prepare("DELETE FROM trades WHERE job = ? AND status = 'new'").bind(id).run();
  for (;;) {
    const all = await items();
    const sent = all.filter((i) => i.state === "sent");
    if (sent.length) {
      const ok = await Promise.all(sent.map((i) => check(d, j, i, Math.max(0, Math.min(9_000, until + 9_000 - Date.now())))));
      if (ok.includes(false)) return false; // no answer yet: nothing new until it is clear
      await progress(d, j, p, await items());
      continue;
    }
    const wait = all.filter((i) => i.state === "wait");
    if (!wait.length) break;
    if ((d.now ?? Date.now()) - j.created_at > GIVE_UP_MS) {
      for (const i of wait) await setItem(d, id, i.n, "failed", "It took too long, so this one was not started.");
      break;
    }
    if (Date.now() >= until) return false;
    const next = wait.slice(0, AT_ONCE);
    if (p.kind === "buy" || p.kind === "sell") await sendMarket(d, j, p, next);
    else if (p.kind === "send") await Promise.all(next.map((i) => send(d, j, p, i)));
    else {
      // All from one wallet: one after the other, so their numbers (nonces) are in order.
      let nonce = 0;
      for (const i of next) nonce = ((await send(d, j, p, i, nonce))?.nonce ?? nonce - 1) + 1;
    }
  }
  if (!j.told) {
    const r = await d.db.prepare("UPDATE fleet_jobs SET told = 1 WHERE id = ? AND told = 0").bind(id).run();
    if (r.meta?.changes) await result(d, j, p, await items());
  }
  // The bot fee of each trade, then the part of whoever brought this person. Never holds up the result.
  const due = (await d.db.prepare("SELECT * FROM trades WHERE job = ? AND status = 'done' AND fee_state = 'due' ORDER BY id").bind(id).all<Trade>()).results ?? [];
  for (let k = 0; k < due.length; k += AT_ONCE) {
    if (Date.now() >= until + 5_000) return false;
    await Promise.all(
      due.slice(k, k + AT_ONCE).map(async (t) => {
        try {
          if (await payFee(d, t)) await payRef(d, t.id);
        } catch (e) {
          console.log("fleet fee", t.id, String((e as Error)?.message ?? e).slice(0, 200));
        }
      }),
    );
  }
  await d.db.prepare("UPDATE fleet_jobs SET state = 'done' WHERE id = ?").bind(id).run();
  return true;
}

async function progress(d: Deps, j: Job, p: Plan, all: Item[]) {
  const id = j.message_id;
  const over = all.filter((i) => i.state === "ok" || i.state === "failed").length;
  if (id && over < all.length) await edit(d, j.user_id, id, `⏳ ${VERB[p.kind]}… ${over} of ${all.length} done`);
}

/** The end of an order, with the numbers from the chain. */
async function result(d: Deps, j: Job, p: Plan, all: Item[]) {
  const ts = (await d.db.prepare("SELECT * FROM trades WHERE job = ? AND status = 'done'").bind(j.id).all<Trade>()).results ?? [];
  const sum = (f: (t: Trade) => bigint) => ts.reduce((a, t) => a + f(t), 0n);
  const ok = all.filter((i) => i.state === "ok");
  const bad = all.filter((i) => i.state === "failed");
  const sym = symOf(p.symbol);
  const tokens = `${amount(ui.n18(sum((t) => BigInt(t.tokens)), p.decimals))} ${sym}`;
  const core = sum((t) => BigInt(t.core));
  const c = `${ok.length} of ${count(all.length)}`;
  const lines = ok.length
    ? {
        buy: [`✅ <b>Bought ${tokens}</b>`, `💳 Spent: ${ui.core(core)}`, `🚗 In ${c}`],
        sell: [`✅ <b>Sold ${tokens}</b>`, `💰 Received: ${ui.core(core - sum((t) => BigInt(t.fee)))}`, `🚗 From ${c}`],
        send: [`✅ <b>Sent ${p.token ? tokens : ui.core(core)}</b>`, `To: <code>${p.to}</code>`, `🚗 From ${c}`],
        share: [`✅ <b>Shared ${p.token ? tokens : ui.core(core)}</b>`, `From: ${ui.walletName(p.from)}`, `🚗 To ${c}${p.even ? `. ${ui.walletName(p.from)} kept its equal part` : ""}`],
      }[p.kind]
    : [`❌ <b>Nothing was ${p.kind === "buy" || p.kind === "sell" ? "traded" : "sent"}</b>`];
  // The same reason once, with all its wallets.
  for (const note of new Set(bad.map((i) => i.note))) lines.push("", `❌ Wallet ${ranges(bad.filter((i) => i.note === note).map((i) => i.n))}: ${esc(note)}`);
  if (p.note) lines.push("", p.note);
  // These wallets hold the token now.
  const got = p.kind === "buy" || p.kind === "share";
  const rows: any[][] = [];
  if (bad.length) rows.push([{text: `🔁 Try the ${bad.length === 1 ? "failed one" : `${bad.length} failed ones`} again`, callback_data: `t:fr:${j.id}`}]);
  if (p.token) rows.push([{text: got ? "🔴 Sell" : "🟢 Buy", callback_data: got && ok.length ? `t:fq:${j.id}` : ui.pack("f", {token: p.token, side: got ? "s" : "b", amt: "", slip: p.slip || 500, w: 1})}]);
  rows.push([FLEET_BTN, ui.MENU_BTN]);
  const e = j.message_id ? await edit(d, j.user_id, j.message_id, lines.join("\n"), {inline_keyboard: rows}) : {ok: false};
  if (!e.ok) await d.tg.send(j.user_id, lines.join("\n"), {reply_markup: {inline_keyboard: rows}});
}

/** Beside the buy scan: goes on with orders whose tap ran out of time. Starts nothing the person didn't agree to. */
export async function fleetCron(d: Deps, budgetMs = 0, pollMs = 4_000): Promise<void> {
  if (!tradeOn(d.env)) return;
  await ensureTradeTables(d.db);
  const end = Date.now() + budgetMs;
  for (;;) {
    const open = (await d.db.prepare("SELECT id, user_id FROM fleet_jobs WHERE state = 'open' ORDER BY RANDOM() LIMIT 5").all<Pick<Job, "id" | "user_id">>()).results ?? [];
    await Promise.all(open.map((j) => withLock(d.db, j.user_id, async () => void (await drive(d, j.id, Math.min(end, Date.now() + 30_000))), () => undefined).catch((e) => console.log("fleet cron", String((e as Error)?.message ?? e).slice(0, 200)))));
    if (Date.now() + pollMs >= end) return;
    await sleep(pollMs);
  }
}

/* ---------- taps and typed answers ---------- */

const hexOf = (h: string | undefined) => (h ? `0x${h}` : "");
/** Buttons "t:f…" that aren't a whole choice. */
export async function onFleetTap(d: Deps, u: TradeUser, data: string, on: any, answer: Answer): Promise<unknown> {
  const id = Number(u.user_id);
  const f = data.slice(3);
  // In the fleet, and on the Distribute page of one mother wallet ("g1+2"), and on the Withdraw page ("o+2").
  const tick = /^(?:(?:g(\d{1,2}))|(o))?([+-])(all|\d{1,2})$/.exec(f);
  if (tick) {
    await answer();
    // One line per wallet, so quick taps one after another can't undo each other.
    const n = tick[4] === "all" ? 0 : Number(tick[4]);
    if (tick[3] === "-") await d.db.prepare(`DELETE FROM fleet_sel WHERE user_id = ?1 AND (?2 = 0 OR n = ?2)`).bind(u.user_id, n).run();
    else await d.db.batch((await walletsOf(d.db, u.user_id)).filter((w) => !n || w.n === n).map((w) => d.db.prepare("INSERT OR IGNORE INTO fleet_sel (user_id, n) VALUES (?, ?)").bind(u.user_id, w.n)));
    return tick[2] ? askFrom(d, u, on) : tick[1] ? askShare(d, u, Number(tick[1]), on) : fleetHome(d, u, on);
  }
  const {all, on: sel} = await ticked(d, u);
  const list = /^l:(\d{1,3})$/.exec(f);
  if (["b", "v"].includes(f) && !sel.length) return answer("Tick the wallets first, or tap ✅ Select all.");
  const how = /^h(\d{1,2})(?::([0-9a-f]{40}))?$/.exec(f);
  // "Next" on the page with the ticks.
  const next = /^u(\d{1,2})$/.exec(f);
  if (f === "oc" && !sel.length) return answer("Select at least one wallet first, or tap ✅ Select all.");
  if (next && !sel.some((w) => w.n !== Number(next[1]))) return answer("Select at least one other wallet first, or tap ✅ Select all.");
  await answer();
  if (list) return askToken(d, u, sel.length ? sel : all, Number(list[1]), on);
  const p = await getPending(d.db, id, d.now);
  const old = () => say(d, u, "That is too old. Start again from 🚗 My fleet.");
  const coin = /^n:(core|[0-9a-f]{40})$/.exec(f);
  if (coin) return askHow(d, u, coin[1] === "core" ? "" : `0x${coin[1]}`, on);
  const to = /^w(\d{1,2})$/.exec(f);
  if (to) {
    const w = await getUser(d.db, id, Number(to[1]));
    const o = await getOut(d, u);
    return o && w ? sendTo(d, u, o, w.address) : old();
  }
  if (f === "p") {
    const o = await getOut(d, u);
    if (!o) return old();
    await setPending(d.db, id, {t: "fleetto", token: o.token}, d.now);
    return d.tg.send(u.user_id, ui.PASTE, {reply_markup: ui.PASTE_REPLY});
  }
  const cut = /^a(25|50|100)$/.exec(f);
  if (cut) {
    const o = await getOut(d, u);
    return o ? askWhere(d, u, {...o, amt: `${cut[1]}%`}, on) : old();
  }
  if (f === "ow") return askOwn(d, u, on);
  if (f === "oc") return askCoin(d, u, on);
  if (f === "ot") {
    const o = await getOut(d, u);
    return !o ? old() : o.amt ? askWhere(d, u, o, on) : askHow(d, u, o.token, on);
  }
  if (f === "ac") {
    const o = await getOut(d, u);
    if (!o) return old();
    await setPending(d.db, id, {t: "fleetsend", token: o.token, to: ""}, d.now);
    return say(d, u, `✏️ <b>How much from each wallet?</b>\n👇 Type it and send it to me:\n\n• The same from each: <b>5</b>\n• A part of each: <b>30%</b>\n• Different amounts: <code>1=20 2=15 3-6=10</code>`, [[ui.STEP_BACK, {text: "Cancel", callback_data: "t:f"}]]);
  }
  // Without a wallet in it: a button from before the mother wallet was part of it.
  const even = /^e(25|50|100)?(?::(\d{1,2})(?::([0-9a-f]{40}))?)?$/.exec(f);
  if (even) {
    const from = even[2] ? Number(even[2]) : p?.t === "fleetshare" ? p.from : 0;
    return from ? shareEvenly(d, u, from, hexOf(even[3]), Number(even[1] ?? 100), sel) : old();
  }
  const custom = /^x(\d{1,2})(?::([0-9a-f]{40}))?$/.exec(f);
  if (custom) {
    const from = Number(custom[1]);
    const to = sel.filter((w) => w.n !== from);
    return to.length ? askShareCustom(d, u, from, hexOf(custom[2]), to) : askShare(d, u, from, on);
  }
  const go = /^k:([0-9a-f]{8})$/.exec(f);
  if (go) return start(d, u, go[1]);
  await clearPending(d.db, id);
  if (f === "b" || f === "v") {
    await visit(d.db, u.user_id, data);
    await setPending(d.db, id, {t: "fleetca", side: f === "b" ? "b" : "s"}, d.now);
    return say(d, u, `Which token do you want to ${f === "b" ? "buy" : "sell"} with ${count(sel.length)}?\nSend me the <b>token address</b>, its <b>memeko link</b> or its <b>$TICKER</b>.`, [[ui.BACK, {text: "Cancel", callback_data: "t:f"}]]);
  }
  if (f === "s") return askFrom(d, u, on);
  const mother = /^d(\d{0,2})(?::([0-9a-f]{40}))?$/.exec(f);
  // With a token: a button from before there were steps.
  if (mother) return mother[2] ? askShareHow(d, u, Number(mother[1]), hexOf(mother[2]), on) : askShare(d, u, Number(mother[1] || MOTHER), on);
  if (next) return askShareCoin(d, u, Number(next[1]), on);
  if (how) return askShareHow(d, u, Number(how[1]), hexOf(how[2]), on);
  const coins = /^m(\d{1,2}):(\d{1,3})$/.exec(f);
  if (coins) return askShareToken(d, u, Number(coins[1]), Number(coins[2]), on);
  const fill = /^t(5|10|20)$/.exec(f);
  if (fill) {
    const made = await addWallets(d.db, d.env, id, Number(fill[1]), d.now);
    if (made) await d.tg.send(u.user_id, `✅ <b>${made} new wallet${made === 1 ? "" : "s"} made.</b> You have ${(await walletsOf(d.db, id)).length} now.\n\nEach one has its own key. Save it: 👛 Wallet → tap the wallet → 🔑 Export key.`);
    return fleetHome(d, u, made ? undefined : on);
  }
  // "Sell" under a finished buy or share: with the wallets that got the token.
  const sell = /^q:([0-9a-f]{8})$/.exec(f);
  if (sell) {
    const j = await d.db.prepare("SELECT * FROM fleet_jobs WHERE id = ? AND user_id = ?").bind(sell[1], u.user_id).first<Job>();
    if (!j) return old();
    const plan = JSON.parse(j.plan) as Plan;
    await d.db.batch([
      d.db.prepare("DELETE FROM fleet_sel WHERE user_id = ?").bind(u.user_id),
      d.db.prepare("INSERT OR IGNORE INTO fleet_sel (user_id, n) SELECT ?, n FROM fleet_items WHERE job = ? AND state = 'ok'").bind(u.user_id, j.id),
    ]);
    return fleetCard(d, u, {token: plan.token, side: "s", amt: "", slip: plan.slip || u.slippage, w: 1});
  }
  const again = /^r:([0-9a-f]{8})$/.exec(f);
  if (again) {
    const j = await d.db.prepare("SELECT * FROM fleet_jobs WHERE id = ? AND user_id = ?").bind(again[1], u.user_id).first<Job>();
    if (!j) return old();
    const bad = (await d.db.prepare("SELECT n, amt FROM fleet_items WHERE job = ? AND state = 'failed' ORDER BY n").bind(j.id).all<Pick<Item, "n" | "amt">>()).results ?? [];
    return bad.length ? confirm(d, u, {...(JSON.parse(j.plan) as Plan), items: bad, note: "", even: false}) : old();
  }
  await d.db.prepare("DELETE FROM meta WHERE key = ?").bind(backKey(u)).run();
  return fleetHome(d, u, on);
}

const sharePlan = (d: Deps, u: TradeUser, from: number, c: Coin, items: Plan["items"], even = false) => confirm(d, u, {kind: "share", token: c.token, symbol: c.symbol, decimals: c.decimals, slip: 0, to: "", from, items, ...(even ? {even} : {})});

export type FleetPending = Extract<Pending, {t: `fleet${string}`}>;
export const isFleet = (p: Pending): p is FleetPending => p.t.startsWith("fleet");

/** The answer to a fleet question. */
export async function onFleetTyped(d: Deps, u: TradeUser, text: string, p: FleetPending, findToken: (ref: Ref) => Promise<string | null>): Promise<unknown> {
  const id = Number(u.user_id);
  const tell = (t: string) => d.tg.send(u.user_id, t);
  if (p.t === "fleetca" || p.t === "fleetcoin") {
    const at = tokenIn(text);
    const ticker = tickerIn(text) ?? (/^[A-Za-z0-9_.-]{1,24}$/.test(text) && !at ? text : null);
    if (!at && !ticker) return tell("Send the token's address, its memeko link, or its $TICKER.");
    const coin = (token: string) => (p.t === "fleetcoin" && p.from ? askShareHow(d, u, p.from, token) : askHow(d, u, token));
    if (p.t === "fleetcoin" && ticker?.toLowerCase() === "core") return coin("");
    const token = await findToken(at ?? {ticker: ticker!});
    if (!token) return;
    if (p.t === "fleetcoin") return coin(token);
    await clearPending(d.db, id);
    return openFleetCard(d, u, token, p.side);
  }
  if (p.t === "fleetto") {
    const own = /^(?:wallet\s*)?(\d{1,2})$/i.exec(text);
    const w = own ? await getUser(d.db, id, Number(own[1])) : null;
    const o = (await getOut(d, u)) ?? {token: p.token, amt: ""};
    if (w) return sendTo(d, u, o, w.address);
    if (!isAddress(text) || !isRealAddress(text) || /^0x0{40}$/.test(text)) return tell("That isn't a valid address. Copy it again from your wallet and send it here.");
    // What is sent to a token contract is lost.
    if (await d.client.readContract({address: text as Hex, abi: erc20Abi, functionName: "totalSupply"}).then(() => true, () => false)) return tell("That is a token's address, not a wallet, so what you send there would be lost. Send a wallet address.");
    return sendTo(d, u, o, text);
  }
  const {on: sel} = await ticked(d, u);
  if (p.t === "fleetsend" || p.t === "fleetshare") {
    const v = readEach(text);
    if (!v) return tell("Send a number like <b>5</b>, or different amounts like <code>1=20 2=15 3-6=10</code>.");
    // "9 CORE" while a token is chosen: they mean something else than what would be sent.
    if (p.token && /core\s*$/i.test(text)) return tell("You picked a token, not CORE. Send only the number, like <b>5</b>, or go ⬅️ Back and pick CORE.");
    if (p.t === "fleetshare" && "all" in v && v.all.endsWith("%")) return shareEvenly(d, u, p.from, p.token ?? "", Number(v.all.slice(0, -1)), sel);
    if (p.t === "fleetsend") return askWhere(d, u, {token: p.token, amt: text.trim()});
    const items = "each" in v ? v.each : sel.filter((w) => w.n !== p.from).map((w) => ({n: w.n, amt: v.all}));
    if (!items.length) return say(d, u, "Tick the wallets first: 🚗 My fleet.");
    const c = await coinOf(d, p.token ?? "");
    return c ? sharePlan(d, u, p.from, c, items) : tell("I can't read that token now. Please try again.");
  }
  const s = ui.unpack(p.state)?.s;
  if (!s) return clearPending(d.db, id);
  if (p.t === "fleeteach") {
    const v = readEach(text);
    if (!v || !("each" in v)) return tell(eachHelp(s.side === "b" ? "CORE to spend" : "part to sell", s.side === "b" ? "" : "%"));
    if (s.side === "b" && v.each.some((i) => i.amt.endsWith("%"))) return tell("Send CORE amounts, like <code>1=20 2=15</code>, not parts.");
    // Selling is in parts: "1=50" means 50%.
    const items = s.side === "b" ? v.each : v.each.map((i) => ({n: i.n, amt: i.amt.endsWith("%") ? i.amt : `${i.amt}%`}));
    if (s.side === "s" && items.some((i) => parseFloat(i.amt) > 100)) return tell("A wallet can sell at most 100%.");
    return confirm(d, u, {...(await tokenPlan(d, s)), items});
  }
  if (p.t === "fleetslip") {
    const v = ui.cleanPercent(text, ui.MAX_SLIP / 100);
    if (!v || v < 0.1) return tell("Send a slippage from <b>0.1</b> to <b>50</b>.");
    s.slip = Math.round(v * 100);
  } else if (s.side === "b") {
    const v = ui.cleanAmount(text);
    if (!v) return tell("Send how much CORE each wallet spends, like <b>15</b>.");
    s.amt = v;
  } else {
    const v = ui.cleanPercent(text, 100);
    if (!v || !Number.isInteger(v)) return tell("Send how much each wallet sells, from <b>1</b> to <b>100</b> (percent).");
    s.amt = String(v);
  }
  await clearPending(d.db, id);
  return fleetCard(d, u, s);
}
