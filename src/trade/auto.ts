// Auto buy: a token address pasted into the private chat is bought at once, with the setup the person prepared.
// Off until they turn it on. Only a bare address or link counts, never an answer to a question, a $TICKER, a forwarded
// message, a longer text or a link from a group.
import {parseEther} from "viem";
import {getMeta, setMeta} from "../db";
import {ensureToken} from "../market";
import {feeBps} from "./engine";
import {confirm, count, ranges, readEach} from "./fleet";
import {show, usdNow, type Deps} from "./screen";
import {clearPending, setPending, walletsOf, type Pending, type TradeUser} from "./store";
import {money} from "../format";
import {visit} from "./nav";
import * as ui from "./ui";

/* eslint-disable @typescript-eslint/no-explicit-any */

interface Setup {
  active: number;
  /** CORE for each wallet. "" = not picked yet. */
  amt: string;
  /** Its own amount per wallet, as JSON [{n, amt}]. "" = the same for each. */
  own: string;
  slip: number;
  /** One bit per wallet: wallet 1 = 1, wallet 2 = 2, wallet 3 = 4… Changed in one step, so quick taps can't undo each other. */
  wallets: number;
}
const AMOUNTS = ["1", "5", "10", "20"];
/** The same token again within this time is more likely a double paste than a second order. */
const AGAIN_MS = 2 * 60_000;

async function setupOf(d: Deps, u: TradeUser): Promise<Setup> {
  const read = () => d.db.prepare("SELECT * FROM auto_buy WHERE user_id = ?").bind(u.user_id).first<Setup>();
  const have = await read();
  if (have) return have;
  // First look: the wallets ticked in the fleet, or the one they trade with. Still off.
  const sel = (await d.db.prepare("SELECT n FROM fleet_sel WHERE user_id = ?").bind(u.user_id).all<{n: number}>()).results ?? [];
  const bits = (sel.length ? sel.map((s) => s.n) : [u.n]).reduce((a, n) => a | (1 << (n - 1)), 0);
  await d.db.prepare("INSERT OR IGNORE INTO auto_buy (user_id, slip, wallets) VALUES (?, ?, ?)").bind(u.user_id, u.slippage, bits).run();
  return (await read())!;
}
const change = (d: Deps, u: TradeUser, set: string, ...v: (string | number)[]) => d.db.prepare(`UPDATE auto_buy SET ${set} WHERE user_id = ?`).bind(...v, u.user_id).run();

/** What one paste buys: a line per wallet. Empty = not ready. */
function lines(s: Setup, have: number[]): {n: number; amt: string}[] {
  const all = s.own ? (JSON.parse(s.own) as {n: number; amt: string}[]) : s.amt ? have.filter((n) => s.wallets & (1 << (n - 1))).map((n) => ({n, amt: s.amt})) : [];
  return all.filter((i) => have.includes(i.n));
}
const total = (items: {amt: string}[]) => items.reduce((a, i) => a + parseEther(i.amt), 0n);

/** For the menu: on or off, and what one paste may spend ("" = nothing picked yet). */
export async function autoLine(d: Deps, u: TradeUser): Promise<{on: boolean; spend: string}> {
  const s = await d.db.prepare("SELECT * FROM auto_buy WHERE user_id = ?").bind(u.user_id).first<Setup>();
  const items = s ? lines(s, (await walletsOf(d.db, u.user_id)).map((w) => w.n)) : [];
  if (!s || !items.length) return {on: !!s?.active, spend: ""};
  const sum = ui.core(total(items));
  const what = items.length === 1 ? `<b>${sum}</b>` : new Set(items.map((i) => i.amt)).size === 1 ? `${ui.core(parseEther(items[0].amt))} × ${count(items.length)} = <b>${sum}</b>` : `<b>${sum}</b> in ${count(items.length)}`;
  return {on: !!s.active, spend: s.active ? `⚡ One paste buys for ${what}` : `⚡ When on, one paste buys for ${what}`};
}

export async function autoScreen(d: Deps, u: TradeUser, on?: any) {
  await visit(d.db, u.user_id, "t:au");
  const [s, all, usd] = [await setupOf(d, u), await walletsOf(d.db, u.user_id), await usdNow(d)];
  const have = all.map((w) => w.n);
  const items = lines(s, have);
  const picked = s.own ? items.map((i) => i.n) : have.filter((n) => s.wallets & (1 << (n - 1)));
  const sum = total(items);
  const own = s.own ? [...new Set(items.map((i) => i.amt))].map((a) => `• ${ranges(items.filter((i) => i.amt === a).map((i) => i.n))}: <b>${a} CORE</b> each`) : [];
  const text = [
    `⚡ <b>Auto buy: ${s.active ? "ON 🟢" : "OFF 🔴"}</b>`,
    "When it is on, paste a token address or its link here and I buy it right away, with this setup. I don't ask again.",
    "",
    `👛 Wallets: <b>${picked.length ? ranges(picked) : "none yet"}</b>`,
    ...(s.own ? own : [`💳 Each wallet: <b>${s.amt ? `${s.amt} CORE` : "not selected"}</b>`]),
    `🧮 One paste spends up to: <b>${ui.core(sum)}</b>${usd && sum > 0n ? ` ≈ ${money(ui.n18(sum) * usd)}` : ""}`,
    `⚙️ Slippage: ${ui.pct(s.slip)} • Fee: ${ui.pct(Number(feeBps(d.env)))}`,
    "",
    "• Keep about 0.1 CORE more in each wallet for network fees. A wallet without enough is left out.",
    "• To only look at a token, send its <b>$TICKER</b>, or <code>/trade</code> and its address.",
    "⚠️ Anyone can make a token. Check the address before you paste it: a bought token can't be given back.",
  ].join("\n");
  await show(d, u.user_id, on, text, {
    inline_keyboard: [
      [s.active ? {text: "⚪ Turn auto buy OFF", callback_data: "t:auoff"} : {text: "🟢 Turn auto buy ON", callback_data: "t:auon"}],
      AMOUNTS.map((v) => ({text: `${!s.own && s.amt === v ? "✓ " : ""}${v} CORE`, callback_data: `t:aum${v}`})),
      [{text: !s.own && s.amt && !AMOUNTS.includes(s.amt) ? `✓ ${s.amt} CORE ✏️` : "✏️ Custom", callback_data: "t:auc"}, {text: `${s.own ? "✓ " : ""}🎛 Different per wallet`, callback_data: "t:aue"}],
      [...ui.SLIPS.map((v) => ({text: `${s.slip === v ? "✓ " : ""}${ui.pct(v)}`, callback_data: `t:aus${v}`})), {text: ui.SLIPS.includes(s.slip) ? "✏️" : `✓ ${ui.pct(s.slip)}`, callback_data: "t:aup"}],
      ...(s.own || all.length < 2
        ? []
        : [...ui.grid(have.map((n) => ({text: `${picked.includes(n) ? "✅ " : ""}${n}`, callback_data: `t:au${picked.includes(n) ? "-" : "+"}${n}`})), 5), [{text: "✅ Select all", callback_data: "t:au+all"}, {text: "✖️ Clear", callback_data: "t:au-all"}]]),
      [{text: "🚗 My fleet", callback_data: "t:f"}, ui.BACK, ui.MENU_BTN],
    ],
  });
}

export async function onAutoTap(d: Deps, u: TradeUser, data: string, on: any, answer: (text?: string) => Promise<unknown>): Promise<unknown> {
  const s = await setupOf(d, u);
  const have = (await walletsOf(d.db, u.user_id)).map((w) => w.n);
  const f = data.slice(4);
  if (f === "on" && !lines(s, have).length) return answer(s.amt || s.own ? "Pick at least one wallet first." : "Pick how much CORE each wallet spends first.");
  await answer();
  const id = Number(u.user_id);
  await clearPending(d.db, id);
  const ask = async (t: "autoamt" | "autoeach" | "autoslip", text: string) => {
    await setPending(d.db, id, {t}, d.now);
    await d.tg.send(u.user_id, text, {reply_markup: ui.backOnly});
  };
  if (f === "c") return ask("autoamt", "Send how much <b>CORE</b> each wallet spends, like <b>1.5</b>.");
  if (f === "e") return ask("autoeach", OWN);
  if (f === "p") return ask("autoslip", "Send your slippage in %, like <b>3</b>.");
  const tick = /^([+-])(all|\d{1,2})$/.exec(f);
  const amt = /^m(\d{1,3})$/.exec(f)?.[1];
  const slip = Number(/^s(\d{3,4})$/.exec(f)?.[1] ?? 0);
  if (f === "on" || f === "off") await change(d, u, "active = ?", f === "on" ? 1 : 0);
  else if (amt && AMOUNTS.includes(amt)) await change(d, u, "amt = ?, own = ''", amt);
  else if (ui.SLIPS.includes(slip)) await change(d, u, "slip = ?", slip);
  else if (tick) {
    const bits = have.filter((n) => tick[2] === "all" || n === Number(tick[2])).reduce((a, n) => a | (1 << (n - 1)), 0);
    await change(d, u, tick[1] === "+" ? "wallets = wallets | ?" : "wallets = wallets & ~?", bits);
  }
  // Nothing left to buy with: then it isn't on either.
  if (!lines(await setupOf(d, u), have).length) await change(d, u, "active = 0");
  return autoScreen(d, u, on);
}
const OWN = "Send each wallet with its own amount of CORE, like this:\n\n<code>1=20 2=15 3-6=1.5</code>\n\nOnly the wallets you write take part.";

export type AutoPending = Extract<Pending, {t: `auto${string}`}>;
export const isAuto = (p: Pending): p is AutoPending => p.t.startsWith("auto");
export async function onAutoTyped(d: Deps, u: TradeUser, text: string, p: AutoPending): Promise<unknown> {
  await setupOf(d, u);
  if (p.t === "autoamt") {
    const v = ui.cleanAmount(text);
    if (!v) return d.tg.send(u.user_id, "Send how much CORE each wallet spends, like <b>1.5</b>.");
    await change(d, u, "amt = ?, own = ''", v);
  } else if (p.t === "autoslip") {
    const v = ui.cleanPercent(text, ui.MAX_SLIP / 100);
    if (!v || v < 0.1) return d.tg.send(u.user_id, "Send a slippage from <b>0.1</b> to <b>50</b>.");
    await change(d, u, "slip = ?", Math.round(v * 100));
  } else {
    const v = readEach(text);
    const n = (await walletsOf(d.db, u.user_id)).length;
    if (!v || !("each" in v) || v.each.some((i) => i.amt.endsWith("%"))) return d.tg.send(u.user_id, OWN);
    const missing = v.each.filter((i) => i.n > n).map((i) => i.n);
    if (missing.length) return d.tg.send(u.user_id, `You don't have wallet ${ranges(missing)}. You have ${count(n)}.`);
    await change(d, u, "own = ?", JSON.stringify(v.each));
  }
  await clearPending(d.db, Number(u.user_id));
  return autoScreen(d, u);
}

/** Only an address or one link, nothing around it, written or pasted by the person. */
export const isBare = (m: any, text: string): boolean => !m.forward_origin && !m.forward_date && !m.via_bot && !!text && !/\s/.test(text);

/** Somebody pasted a token. True when auto buy took care of it; false = show the normal card. */
export async function autoBuy(d: Deps, u: TradeUser, token: string, messageId: number): Promise<boolean> {
  const s = await d.db.prepare("SELECT * FROM auto_buy WHERE user_id = ? AND active = 1").bind(u.user_id).first<Setup>();
  if (!s) return false;
  const items = lines(s, (await walletsOf(d.db, u.user_id)).map((w) => w.n));
  const t = items.length ? await ensureToken(d.db, d.client, token) : null;
  if (!t) return false;
  const id = await orderId(u.user_id, messageId);
  if (await d.db.prepare("SELECT 1 FROM fleet_jobs WHERE id = ?").bind(id).first()) return true; // this very message, again
  const now = d.now ?? Date.now();
  const last = await getMeta(d.db, `autolast:${u.user_id}`);
  const again = last?.value === token && now - last.ts < AGAIN_MS;
  await setMeta(d.db, `autolast:${u.user_id}`, token, now);
  const plan = {kind: "buy" as const, token, symbol: t.symbol || "TOKEN", decimals: t.decimals, slip: s.slip, to: "", from: 0, items};
  await confirm(d, u, plan, {id, stop: again ? "You pasted this token a moment ago, so I ask this time." : ""});
  return true;
}
/** The order's name comes from the message, so a message that is delivered twice buys once. */
async function orderId(user: string, messageId: number): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`auto:${user}:${messageId}`)));
  return [...h.slice(0, 4)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
