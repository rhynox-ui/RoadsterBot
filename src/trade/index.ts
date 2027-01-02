// Trading in the bot's private chat. A part of its own: its buttons all start with "t:", it has its own tables, and an
// error here is caught here, so buy alerts, raids, protection and the leaderboard never notice it.
import {isAddress as isRealAddress, parseEther} from "viem";
import {erc20Abi, isAddress} from "../chain";
import {getMeta, setMeta} from "../db";
import {amount, esc} from "../format";
import {ensureToken, searchMemeko} from "../market";
import {PAIR_OFF, pairOff, balances, claimTap, fail, feeBps, maxSend, mayRetry, openTrade, payFee, payRef, plainError, quote, settle, trade, tokenAbi, transferGas, TRIES, wasReverted, withdraw, withdrawToken, withLock} from "./engine";
import {searchPairs, sendCard, tokenInfo} from "./info";
import {readKey, addWallet, clearPending, ensureTradeTables, getPending, getUser, importWallet, MAX_WALLETS, nextNumbers, positionOf, setPending, maybeHeld, tradeOn, userWallet, useWallet, walletKey, walletsOf, TradeError, type Trade, type TradeUser} from "./store";
import {poolToken, privateRoute, SCREENS, tickerIn, tokenIn, type Ref} from "./route";
import {join, referCron, referView} from "./refer";
import * as ui from "./ui";
import {coreIn, FLEET_OPS, fleetHome, fleetOp, isFleet, askFrom, askShare, MOTHER, onFleetTap, onFleetTyped, openJob} from "./fleet";
import {tokensOf} from "./found";
import {autoBuy, autoLine, autoScreen, isAuto, isBare, onAutoTap, onAutoTyped} from "./auto";
import {backTo, sendsNew, visit} from "./nav";
import {forgetGone, isRemoveTap, onRemoveTap} from "./remove";
import {onExportTap} from "./export";
import {adminNews, adminView, isOwner, ownerMenu} from "./admin";
import {onAdminTap} from "./panel";
import {edit, show, usdNow, type Deps} from "./screen";

export {tradeOn} from "./store";
export type {Deps} from "./screen";
export {fleetCron} from "./fleet";
type Hex = `0x${string}`;
/* eslint-disable @typescript-eslint/no-explicit-any */

/** The menu in the private chat once trading is on. */
export const PRIVATE_COMMANDS = [
  {command: "start", description: "Open Roadster Trade"},
  {command: "trade", description: "Buy and sell Core tokens"},
  {command: "positions", description: "Your tokens and profit"},
  {command: "wallet", description: "Your trading wallet"},
  {command: "withdraw", description: "Send CORE or tokens out"},
  {command: "distribute", description: "Share CORE or tokens to your wallets"},
  {command: "fleet", description: "Many wallets at once"},
  {command: "autobuy", description: "Paste an address, bought at once"},
  {command: "referral", description: "Bring friends, earn 20% of the fee"},
  {command: "add", description: "Group bot: buy alerts and raids"},
  {command: "leaderboard", description: "Top drivers in the Roadster game"},
  {command: "help", description: "How it works"},
];

/** "Wallet 2" for people with more than one wallet, else nothing. */
const nameOf = async (d: Deps, u: TradeUser) => (u.n > 1 || (await walletsOf(d.db, u.user_id)).length > 1 ? ui.walletName(u.n) : "");

async function card(d: Deps, u: TradeUser, s: ui.State, fresh = false) {
  const info = await tokenInfo(d, s.token, fresh);
  if (!info) return null;
  const [bal, usd, pos, all] = await Promise.all([balances(d.client, u.address, s.token), usdNow(d), positionOf(d.db, u.user_id, u.n, s.token), walletsOf(d.db, u.user_id)]);
  const bps = Number(feeBps(d.env));
  const net = (v: bigint) => (v * BigInt(10_000 - bps)) / 10_000n;
  const size = s.side === "b" ? net(s.amt ? parseEther(s.amt) : 10n ** 18n) : (bal.tokens * BigInt(s.amt || "0")) / 100n;
  const [q, w] = await Promise.all([
    quote(d, s.side === "b" ? "buy" : "sell", s.token, size).catch(() => null),
    bal.tokens > 0n ? quote(d, "sell", s.token, bal.tokens).catch(() => null) : null,
  ]);
  const data: ui.CardData = {
    info, s, held: bal.tokens, core: bal.core, coreUsd: usd, feeBps: bps, pos, worth: w?.out ?? null, wallets: all.length,
    est: q ? {out: s.side === "b" ? q.out : net(q.out), name: q.name, impact: q.impact, over: !!q.max && q.out > q.max, tax: q.tax} : w ? {out: 0n, name: w.name, impact: 0, over: false, tax: w.tax} : null,
  };
  const off = !q && !w && (await pairOff(d, s.token));
  return {info, text: `${ui.cardText(data)}${off ? `\n\n⚠️ ${PAIR_OFF}` : ""}`, markup: ui.cardButtons(info, s, d.env.MEMEKO_SITE, bal.tokens > 0n, all.length)};
}

async function openCard(d: Deps, u: TradeUser, s: ui.State) {
  const c = await card(d, u, s);
  if (!c) return void (await d.tg.send(u.user_id, "I can't read a token at that address on Core. Check it and try again.", {reply_markup: ui.MENU}));
  await visit(d.db, u.user_id, ui.pack("o", s));
  await sendCard(d, u.user_id, c.info, c.text, c.markup);
}

async function redraw(d: Deps, u: TradeUser, on: any, s: ui.State, fresh = false) {
  const c = await card(d, u, s, fresh);
  if (!c || !on?.message_id) return;
  await visit(d.db, u.user_id, ui.pack("o", s));
  if (on.photo) await d.tg.call("editMessageCaption", {chat_id: u.user_id, message_id: on.message_id, caption: c.text, parse_mode: "HTML", reply_markup: c.markup});
  else await edit(d, u.user_id, on.message_id, c.text, c.markup);
}

async function menu(d: Deps, u: TradeUser, on?: any) {
  await visit(d.db, u.user_id, "t:menu");
  const all = await walletsOf(d.db, u.user_id);
  // The menu must open even when the other wallets can't be read now: then it leaves out the total.
  const [bals, usd, name, auto] = await Promise.all([all.length > 1 ? coreIn(d.client, all).catch(() => null) : null, usdNow(d), nameOf(d, u), autoLine(d, u)]);
  const bal = bals?.[all.findIndex((w) => w.n === u.n)] ?? (await d.client.getBalance({address: u.address}));
  const total = bals ? {n: all.length, bal: bals.reduce((a, b) => a + b, 0n)} : null;
  await show(d, u.user_id, on, ui.menuText(u.address, bal, usd, name, auto, total), ui.MENU);
}
async function wallet(d: Deps, u: TradeUser, on?: any) {
  await visit(d.db, u.user_id, "t:wal");
  const all = await walletsOf(d.db, u.user_id);
  const [usd, bals, gone] = await Promise.all([usdNow(d), coreIn(d.client, all), d.db.prepare("SELECT 1 AS x FROM trade_gone WHERE user_id = ? LIMIT 1").bind(u.user_id).first()]);
  const text = all.length > 1 ? ui.walletsText(all.map((w, i) => ({...w, bal: bals[i]})), u.n, usd) : ui.walletText(u.address, bals[0], usd);
  await show(d, u.user_id, on, text, ui.walletButtons(all.map((w) => w.n), u.n, nextNumbers(all.map((w) => w.n), 1)[0], !!gone));
}

async function refer(d: Deps, u: TradeUser, on?: any) {
  await visit(d.db, u.user_id, "t:ref");
  const v = await referView(d, u.user_id);
  await show(d, u.user_id, on, v.text, v.markup);
}

/** Tokens this wallet holds, of those the bot knows. */
async function heldTokens(d: Deps, u: TradeUser): Promise<{t: string; n: bigint}[]> {
  const tokens = await maybeHeld(d.db, u.user_id);
  if (!tokens.length) return [];
  const held = await d.client.multicall({contracts: tokens.map((t) => ({address: t as Hex, abi: tokenAbi, functionName: "balanceOf" as const, args: [u.address] as const})), allowFailure: true, batchSize: 8192});
  return tokens.map((t, i) => ({t, n: held[i]?.status === "success" ? (held[i].result as bigint) : 0n})).filter((x) => x.n > 0n).slice(0, 10);
}

async function positions(d: Deps, u: TradeUser, on?: any) {
  await visit(d.db, u.user_id, "t:pos");
  const [bal, usd, have] = await Promise.all([d.client.getBalance({address: u.address}), usdNow(d), heldTokens(d, u)]);
  const hs = await Promise.all(
    have.map(async ({t, n}): Promise<ui.Holding | null> => {
      const [info, q, pos] = await Promise.all([ensureToken(d.db, d.client, t), quote(d, "sell", t, n).catch(() => null), positionOf(d.db, u.user_id, u.n, t)]);
      return info ? {info, held: n, worth: q?.out ?? null, pos} : null;
    }),
  );
  const list = hs.filter((h): h is ui.Holding => h !== null);
  await show(d, u.user_id, on, ui.positionsText(list, bal, usd, await nameOf(d, u)), ui.positionsButtons(list, u.slippage, u.n));
}

/** Waits for the chain, then tells the person and takes the fee. Safe to run twice for one trade. */
async function finish(d: Deps, t: Trade, waitMs: number): Promise<boolean> {
  const r = await settle(d, t, waitMs);
  if (r.state === "waiting") return false;
  if (r.mine) {
    const text = ui.resultText(r.trade);
    const markup = {inline_keyboard: [[...(t.token ? [{text: "↩️ Token", callback_data: ui.pack("o", {token: t.token, side: t.side === "buy" ? "s" : "b", amt: "", slip: 500, w: t.w})}] : []), {text: "📊 Positions", callback_data: "t:pos"}, ui.MENU_BTN]]};
    const e = t.message_id ? await edit(d, t.user_id, t.message_id, text, markup) : {ok: false};
    if (!e.ok) await d.tg.send(t.user_id, text, {reply_markup: markup});
  }
  const fee = r.state === "done" && (await payFee(d, r.trade).catch((e) => (console.log("trade fee", t.id, String((e as Error)?.message ?? e).slice(0, 200)), false)));
  // Only after the fee is on the chain, so the two can't get in each other's way. Otherwise the every-minute job does it.
  if (fee) await payRef(d, r.trade.id).catch((e) => console.log("referral", t.id, String((e as Error)?.message ?? e).slice(0, 200)));
  return true;
}

const done = async (d: Deps, t: Trade) => !!(await d.client.getTransactionReceipt({hash: t.hash as `0x${string}`}).catch(() => null));
/** A new try starts only this long after the tap. */
const RETRY_MS = 15_000;

/**
 * One tap = at most one trade: a lock per person, one record per tap, and the record comes before the send. A buy or
 * sell gets up to three tries, and the next one starts only when the one before surely can't happen any more.
 */
async function run(d: Deps, u: TradeUser, req: string, side: Trade["side"], start: string, send: (messageId: number | null, attempt: number, req: string) => Promise<Trade>): Promise<boolean> {
  return withLock(
    d.db,
    u.user_id,
    async () => {
      if ((await openTrade(d.db, u.user_id)) || (await openJob(d.db, u.user_id))) {
        await d.tg.send(u.user_id, "⏳ Your last trade is still confirming. Give it a moment.");
        return false;
      }
      if (!(await claimTap(d, req, u.user_id, u.n, side))) return false;
      const m = await d.tg.call<{message_id: number}>("sendMessage", {chat_id: u.user_id, text: start, parse_mode: "HTML"});
      const id = m.result?.message_id ?? null;
      if (id) await d.db.prepare("UPDATE trades SET message_id = ? WHERE req = ?").bind(id, req).run();
      const t0 = Date.now();
      let t: Trade | undefined;
      for (let attempt = 1; !t; attempt++) {
        const name = attempt > 1 ? `${req}:${attempt}` : req;
        const more = side !== "withdraw" && attempt < TRIES;
        try {
          if (attempt > 1 && !(await claimTap(d, name, u.user_id, u.n, side))) return false;
          const sent = await send(id, attempt, name);
          if (more) {
            if (id && attempt === 1) await edit(d, u.user_id, id, ui.sentText(sent));
            // settle() would call it failed; here a trade the chain turned down gets a new price first. fail() is true
            // for one run only, so nobody else can have told the person about it.
            const end = Date.now() + 12_000;
            while (Date.now() < end && !(await done(d, sent))) await new Promise((r) => setTimeout(r, 1000));
            if (Date.now() - t0 < RETRY_MS && (await wasReverted(d.client, sent.hash)) && (await fail(d.db, sent.id))) {
              if (id) await edit(d, u.user_id, id, "⏳ The price moved. Trying again with a new price…");
              continue;
            }
          }
          t = sent;
        } catch (e) {
          console.log("trade", side, String((e as Error)?.message ?? e).slice(0, 200));
          await d.db.prepare("UPDATE trades SET status = 'failed' WHERE req = ? AND status = 'new'").bind(name).run();
          if (more && mayRetry(e) && Date.now() - t0 < RETRY_MS && !(await openTrade(d.db, u.user_id))) continue;
          const text = `❌ ${plainError(e)}`;
          if (id) await edit(d, u.user_id, id, text, {inline_keyboard: [[ui.STEP_BACK, ui.MENU_BTN]]});
          else await d.tg.send(u.user_id, text);
          return false;
        }
      }
      if (id) await edit(d, u.user_id, id, ui.sentText(t));
      return finish(d, t, 20_000);
    },
    async () => {
      await d.tg.send(u.user_id, "⏳ A trade is already going through. Give it a moment.");
      return false;
    },
  );
}

async function go(d: Deps, u: TradeUser, q: any, s: ui.State) {
  const t = await ensureToken(d.db, d.client, s.token);
  if (!t) return;
  const buy = s.side === "b";
  let size = buy ? parseEther(s.amt) : 0n;
  if (!buy) size = ((await balances(d.client, u.address, s.token)).tokens * BigInt(s.amt)) / 100n;
  const agreed = {};
  const ok = await run(d, u, `q:${q.id}`, buy ? "buy" : "sell", `⏳ ${buy ? `Buying with ${s.amt} CORE` : `Selling ${s.amt}%`}…`, (messageId, attempt, req) =>
    trade(d, u, {req, attempt, agreed, side: buy ? "buy" : "sell", token: s.token, symbol: t.symbol || "TOKEN", decimals: t.decimals, amount: size, slippage: s.slip, messageId}),
  );
  // The amount is cleared, so a second trade needs a new choice.
  if (ok) await redraw(d, u, q.message, {...s, amt: ""}, true);
}

/** Ends whatever was being asked, in trading and in group setup. */
async function closeQuestions(d: Deps, id: number) {
  await clearPending(d.db, id);
  await d.db.prepare("DELETE FROM meta WHERE key = ?").bind(`sess:${id}`).run();
}

/** The token address behind a link or $TICKER. Null when the person was already told what to do. */
async function findToken(d: Deps, u: TradeUser, ref: Ref): Promise<string | null> {
  if ("ticker" in ref) {
    const me = u.user_id;
    const own = await searchMemeko(d.db, ref.ticker);
    const hits = [...own, ...(await searchPairs(ref.ticker)).filter((p) => !own.some((o) => o.address === p.address))];
    if (hits.length === 1) return hits[0].address;
    if (!hits.length) await d.tg.send(me, `No memeko token is called $${esc(ref.ticker)}. Paste its address instead.`, {reply_markup: {inline_keyboard: [[ui.STEP_BACK, ui.MENU_BTN]]}});
    else
      await d.tg.send(me, `More than one token is called $${esc(ref.ticker)}. Which one?`, {
        reply_markup: {inline_keyboard: [...hits.slice(0, 8).map((h) => [{text: `${h.name.slice(0, 24)} · ${h.address.slice(0, 6)}…${h.address.slice(-4)}`, callback_data: ui.pack("o", {token: h.address, side: "b", amt: "", slip: 500, w: u.n})}]), [ui.MENU_BTN]]},
      });
    return null;
  }
  return ref.pool ? poolToken(d.client, ref.address) : ref.address;
}

/**
 * A private message. `step` is what group setup is waiting for. True when it was answered here; false leaves it to the
 * group side (its setup, its links and /leaderboard). See route.ts for the rules.
 */
export async function onTradeMessage(d: Deps, m: any, c: {cmd: string; args: string[]} | null, step: string | null, groupCommands: ReadonlySet<string>): Promise<boolean> {
  const id: number = m.from.id;
  const me = String(id);
  if (!tradeOn(d.env)) {
    if (!c || !SCREENS.has(c.cmd)) return false;
    await d.tg.send(me, "Trading isn't switched on yet. Please check back soon.\n\nFor buy alerts and raids in your group, send /add.");
    return true;
  }
  const text: string = (m.text ?? m.caption ?? "").trim();
  const pending = c ? null : await getPending(d.db, id, d.now);
  const r = privateRoute({cmd: c?.cmd ?? null, args: c?.args ?? [], text, step, pending, groupCommands});
  if (r.to === "group") {
    if (c) await closeQuestions(d, id);
    return false;
  }
  // Auto buy is only for a token pasted by itself. Not while something else was asked, also when that question is old by now:
  // then the address may be meant for a withdrawal.
  const asked = c || step || (pending && pending.t !== "ca") || (!pending && (await getMeta(d.db, `tp:${id}`)));
  const paste = r.to === "token" && "address" in r.ref && !asked && isBare(m, text);
  if (r.to !== "answer") await closeQuestions(d, id);
  if (r.to === "help") {
    await d.tg.send(me, ui.HELP, {reply_markup: ui.HELP_BUTTONS});
    return true;
  }
  // For anybody else /admin is a word the bot doesn't know.
  const owner = r.to === "admin" && (await isOwner(d, id));
  if (owner) {
    return guarded(d, me, async () => {
      await ensureTradeTables(d.db);
      await visit(d.db, me, "t:adm");
      await adminView(d, me);
    });
  }
  if (r.to === "grouponly") {
    await d.tg.send(me, `/${c!.cmd} works in your group: send it there. Or set the group up from here.`, {reply_markup: ui.GROUP_BUTTONS});
    return true;
  }
  if (r.to === "unknown" || r.to === "admin") {
    if (readKey(text)) {
      const gone = await d.tg.call("deleteMessage", {chat_id: me, message_id: m.message_id});
      await d.tg.send(me, `🔐 That looks like a private key, so I ${gone.ok ? "deleted your message" : "didn't use it. <b>Please delete your message</b>"}. To add a wallet, tap 📥 Import wallet first.`, {reply_markup: {inline_keyboard: [[{text: "📥 Import wallet", callback_data: "t:wi"}, ui.MENU_BTN]]}});
      return true;
    }
    await d.tg.send(me, "To trade, send me a <b>token address</b>, a <b>memeko link</b> or a <b>$TICKER</b>. For everything else, tap a button. 👇", {reply_markup: ui.MENU});
    return true;
  }
  if (r.to === "home") {
    try {
      await ensureTradeTables(d.db);
      const u = await userWallet(d.db, d.env, id, d.now);
      if (r.ref && (await join(d, me, r.ref))) await d.tg.send(me, "🎉 You joined with a friend's link. Welcome to Roadster Trade!");
      // Takes away the "Select a group" keys left from group setup, so the menu stands alone.
      const k = await d.tg.call<{message_id: number}>("sendMessage", {chat_id: me, text: "🏎️", disable_notification: true, reply_markup: {remove_keyboard: true}});
      if (k.result?.message_id) await d.tg.call("deleteMessage", {chat_id: me, message_id: k.result.message_id});
      await menu(d, u);
      return true;
    } catch (e) {
      // Trading has a problem: /start still opens the group side.
      console.log("trade start", String((e as Error)?.message ?? e).slice(0, 200));
      return false;
    }
  }
  return guarded(d, me, async () => {
    await ensureTradeTables(d.db);
    const u = await userWallet(d.db, d.env, id, d.now);
    if (r.to === "answer" && pending!.t === "key") return onKey(d, u, m, text);
    if (r.to === "answer" && isFleet(pending!)) return onFleetTyped(d, u, text, pending, (ref) => findToken(d, u, ref));
    if (r.to === "answer" && isAuto(pending!)) return onAutoTyped(d, u, text, pending);
    if (r.to === "answer") return onTyped(d, u, text, pending!);
    if (r.to === "token") {
      const token = await findToken(d, u, r.ref);
      if (token && paste && (await autoBuy(d, u, token, m.message_id))) return;
      return token ? openCard(d, u, {token, side: "b", amt: "", slip: u.slippage, w: u.n}) : undefined;
    }
    if (r.to !== "screen") return;
    if (r.cmd === "positions") return positions(d, u);
    if (r.cmd === "wallet") return wallet(d, u);
    if (r.cmd === "withdraw") return askWithdraw(d, u);
    if (r.cmd === "distribute") return askShare(d, u, MOTHER);
    if (r.cmd === "referral") return refer(d, u);
    if (r.cmd === "fleet") return fleetHome(d, u);
    if (r.cmd === "autobuy") return autoScreen(d, u);
    return menu(d, u);
  });
}

/** Asks for the private key of a wallet to add. */
async function askKey(d: Deps, u: TradeUser) {
  if ((await walletsOf(d.db, u.user_id)).length >= MAX_WALLETS) return void (await d.tg.send(u.user_id, `You already have ${MAX_WALLETS} wallets, the most there can be.`, {reply_markup: {inline_keyboard: [[{text: "👛 Wallet", callback_data: "t:wal"}, ui.STEP_BACK, ui.MENU_BTN]]}}));
  await visit(d.db, u.user_id, "t:wi");
  await setPending(d.db, Number(u.user_id), {t: "key"}, d.now);
  await d.tg.send(u.user_id, ui.IMPORT, {reply_markup: {inline_keyboard: [[ui.BACK, {text: "Cancel", callback_data: "t:wal"}]]}});
}

/** The answer to askKey. Whatever was sent is deleted from the chat first: a key with a typo is still nearly a key. */
async function onKey(d: Deps, u: TradeUser, m: any, text: string) {
  const gone = (await d.tg.call("deleteMessage", {chat_id: u.user_id, message_id: m.message_id})).ok;
  const left = gone ? "" : "\n\n⚠️ I couldn't delete your message. <b>Please delete it yourself now.</b>";
  const key = readKey(text);
  if (!key) {
    const words = text.split(/\s+/).length;
    const why = words >= 12 && words <= 24 ? "That looks like a recovery phrase. It opens <b>all</b> your wallets, so never send it to anyone, also not to me. I need the <b>private key</b> of one wallet." : isAddress(text) ? "That is the wallet's address. I need its <b>private key</b>." : "That isn't a private key. It has 64 letters and numbers, sometimes with 0x in front.";
    return void (await d.tg.send(u.user_id, `${why}${left}\n\nSend it here, or tap Cancel.`, {reply_markup: {inline_keyboard: [[ui.BACK, {text: "Cancel", callback_data: "t:wal"}]]}}));
  }
  await clearPending(d.db, Number(u.user_id));
  const r = await importWallet(d.db, d.env, Number(u.user_id), key, d.now);
  const done = r.state === "added" ? `✅ <b>Imported as ${ui.walletName(r.n)}.</b> Tap it below to trade with it.${gone ? "\nI deleted your message with the key." : ""}` : r.state === "have" ? `You already have this wallet: it is <b>${ui.walletName(r.n)}</b>.` : `You already have ${MAX_WALLETS} wallets, the most there can be.`;
  await d.tg.send(u.user_id, done + left);
  await wallet(d, u);
}

async function walletN(d: Deps, u: TradeUser, n: number): Promise<TradeUser> {
  const w = n === u.n ? u : await getUser(d.db, u.user_id, n);
  if (!w) throw new TradeError("I can't find that wallet. Open 👛 Wallet and try again.");
  return w;
}

/** CORE or a token, with what this wallet can send of it now. Null when it isn't a token. */
async function coinOf(d: Deps, u: TradeUser, token?: string): Promise<ui.Coin | null> {
  if (!token) return {...ui.CORE_COIN, max: await maxSend(d, u)};
  const [t, n] = await Promise.all([ensureToken(d.db, d.client, token), d.client.readContract({address: token as Hex, abi: tokenAbi, functionName: "balanceOf", args: [u.address]}).catch(() => null)]);
  return t && n !== null ? {token: token.toLowerCase(), symbol: t.symbol || "TOKEN", decimals: t.decimals, max: n} : null;
}
const needCoin = async (d: Deps, u: TradeUser, token?: string) => {
  const c = await coinOf(d, u, token);
  if (!c) throw new TradeError("I can't read that token now. Please try again.");
  return c;
};

/** With more than one wallet it starts with "which wallets" (fleet.ts). 1. What to send: CORE, or one of the tokens. */
async function askWithdraw(d: Deps, u: TradeUser, on?: any) {
  if ((await walletsOf(d.db, u.user_id)).length > 1) return askFrom(d, u, on);
  const core = await needCoin(d, u);
  await visit(d.db, u.user_id, "t:wd");
  await setPending(d.db, Number(u.user_id), {t: "wtoken", w: u.n}, d.now);
  await show(d, u.user_id, on, ui.pickText(await nameOf(d, u)), ui.pickButtons(amount(ui.n18(core.max)), `t:wc:core:${u.n}`, `t:wl:0:${u.n}`));
}

/** 1b. Every token in the wallet, also those that were sent to it from outside. */
async function askToken(d: Deps, u: TradeUser, page: number, on: any) {
  if (!page) await d.tg.call("sendChatAction", {chat_id: u.user_id, action: "typing"});
  const {held, hidden} = await tokensOf(d, u, [u.address], !page);
  await visit(d.db, u.user_id, `t:wl:${page}:${u.n}`);
  await setPending(d.db, Number(u.user_id), {t: "wtoken", w: u.n}, d.now);
  await show(d, u.user_id, on, ui.tokensText(ui.walletName(u.n), held.length, hidden), ui.tokensButtons(held, page, (t) => `t:wc:${t}:${u.n}`, (p) => `t:wl:${p}:${u.n}`));
}

/** 2. How much. */
async function askHow(d: Deps, u: TradeUser, token?: string, on?: any) {
  const c = await needCoin(d, u, token);
  if (c.max <= 0n) return void (await d.tg.send(u.user_id, `This wallet has no ${esc(c.symbol.slice(0, 16))} to send.`, {reply_markup: {inline_keyboard: [[{text: "📤 Withdraw", callback_data: "t:wd"}, ui.STEP_BACK, ui.MENU_BTN]]}}));
  if (token && (await d.client.getBalance({address: u.address})) < (await transferGas(d.client))) return void (await d.tg.send(u.user_id, "This wallet needs a little CORE for the network fee. Add about 0.1 CORE, then try again.", {reply_markup: {inline_keyboard: [[{text: "👛 Wallet", callback_data: "t:wal"}, ui.STEP_BACK, ui.MENU_BTN]]}}));
  await visit(d.db, u.user_id, `t:wc:${token ? token.toLowerCase().slice(2) : "core"}:${u.n}`);
  await setPending(d.db, Number(u.user_id), {t: "wamount", ...(token ? {token} : {}), w: u.n}, d.now);
  await show(d, u.user_id, on, ui.howText(c, await nameOf(d, u)), ui.howButtons(c));
}

/** 3. Where to. `amt`: as typed or tapped, "250" or "50%". `list`: their own wallets, one button each. */
async function askTo(d: Deps, u: TradeUser, token: string | undefined, amt: string, on?: any, list = false) {
  const c = await needCoin(d, u, token);
  const a = ui.typedAmount(amt, c);
  if (!a) return void (await d.tg.send(u.user_id, "Send a number like <b>250</b>, or a part like <b>30%</b>."));
  if (a > c.max) return void (await d.tg.send(u.user_id, tooMuch(c)));
  await setPending(d.db, Number(u.user_id), {t: "to", amt, ...(token ? {token} : {}), w: u.n}, d.now);
  const mine = (await walletsOf(d.db, u.user_id)).filter((w) => w.n !== u.n);
  const cancel = {text: "Cancel", callback_data: "t:menu"};
  if (list) return void (await show(d, u.user_id, on, ui.stepText("📤 <b>Withdraw</b>", 3, 3, [], "Which of your wallets gets it?", "👇 Tap one."), {inline_keyboard: [...ui.grid(mine.map((w) => ({text: `➡️ ${w.n}`, callback_data: `t:to:${w.n}`})), 5), [{text: "⬅️ Back", callback_data: "t:tb"}, cancel]]}));
  const own = mine.length > 4 ? [[{text: "👛 To one of my wallets", callback_data: "t:tw"}]] : ui.grid(mine.map((w) => ({text: `➡️ My ${ui.walletName(w.n)}`, callback_data: `t:to:${w.n}`})), 2);
  await show(d, u.user_id, on, ui.whereText(c, a, mine.length > 0, await nameOf(d, u)), {inline_keyboard: [[ui.pasteBtn("t:tp")], ...own, [ui.STEP_BACK, cancel]]});
}
const tooMuch = (c: ui.Coin) => `You can send up to ${ui.exact(c.max, c.decimals)} ${esc(c.symbol.slice(0, 16))}. Send a smaller number.`;

/** 4. Are you sure. */
async function askConfirm(d: Deps, u: TradeUser, to: string, token: string | undefined, amt: string) {
  const c = await needCoin(d, u, token);
  const a = ui.typedAmount(amt, c) ?? 0n;
  if (a <= 0n || a > c.max) return void (await d.tg.send(u.user_id, tooMuch(c)));
  const k = crypto.randomUUID().slice(0, 8);
  await setPending(d.db, Number(u.user_id), {t: "wok", to, amt, amount: String(a), ...(c.token ? {token: c.token} : {}), w: u.n, k}, d.now);
  await d.tg.send(u.user_id, ui.confirmText(c, a, to, await nameOf(d, u)), {reply_markup: {inline_keyboard: [[{text: "✅ Yes, send it", callback_data: `t:wok:${k}`}, {text: "Cancel", callback_data: "t:menu"}], [ui.STEP_BACK]]}});
}

async function onTyped(d: Deps, active: TradeUser, text: string, p: NonNullable<Awaited<ReturnType<typeof getPending>>>) {
  // The answer belongs to the wallet the question was asked for, also when another one was picked since.
  const n = p.t === "ca" || p.t === "key" || isFleet(p) || isAuto(p) ? active.n : "state" in p ? (ui.unpack(p.state)?.s.w ?? 1) : (p.w ?? 1);
  const u = await walletN(d, active, n);
  const id = Number(u.user_id);
  const say = (t: string) => d.tg.send(u.user_id, t);
  if (isFleet(p) || isAuto(p)) return;
  if (p.t === "wtoken") {
    const ticker = tickerIn(text);
    const at = tokenIn(text);
    const token = at || ticker ? await findToken(d, u, at ?? {ticker: ticker!}) : null;
    if (ticker && !token) return;
    if (!token || !(await coinOf(d, u, token))) return void (await say("Tap what you want to send first, or send me a <b>token's address</b>. I ask how much and where to after that."));
    return askHow(d, u, token);
  }
  if (p.t === "to") {
    if (!isAddress(text) || !isRealAddress(text)) return void (await say("That isn't a valid address. Copy it again from your wallet and send it here."));
    if (/^0x0{40}$/.test(text) || text.toLowerCase() === u.address.toLowerCase()) return void (await say("It can't be sent to that address. Send another one."));
    // What is sent to a token contract is lost. Other contracts (a Safe wallet) are fine.
    if (await d.client.readContract({address: text as Hex, abi: erc20Abi, functionName: "totalSupply"}).then(() => true, () => false)) return void (await d.tg.send(u.user_id, "That is a token's address, not a wallet, so what you send there would be lost. Send a wallet address, or trade the token.", {reply_markup: {inline_keyboard: [[{text: "💰 Trade it", callback_data: ui.pack("o", {token: text.toLowerCase(), side: "b", amt: "", slip: 500, w: u.n})}, {text: "Cancel", callback_data: "t:menu"}]]}}));
    return p.amt ? askConfirm(d, u, text, p.token, p.amt) : askHow(d, u, p.token);
  }
  if (p.t === "wamount") return askTo(d, u, p.token, text);
  if (p.t === "amount" || p.t === "slippage") {
    const s = ui.unpack(p.state)?.s;
    if (!s) return clearPending(d.db, id);
    if (p.t === "slippage") {
      const v = ui.cleanPercent(text, ui.MAX_SLIP / 100);
      if (!v || v < 0.1) return void (await say("Send a slippage from <b>0.1</b> to <b>50</b>."));
      s.slip = Math.round(v * 100);
    } else if (s.side === "b") {
      const v = ui.cleanAmount(text);
      if (!v) return void (await say("Send how much CORE, like <b>250</b>."));
      s.amt = v;
    } else {
      const v = ui.cleanPercent(text, 100);
      if (!v || !Number.isInteger(v)) return void (await say("Send how much of it to sell, from <b>1</b> to <b>100</b> (percent)."));
      s.amt = String(v);
    }
    await clearPending(d.db, id);
    return openCard(d, u, s);
  }
  if (p.t === "ca") {
    // Addresses and links never get here (see route.ts). A name works with or without the $.
    if (!/^\$?[A-Za-z0-9_.-]{1,24}$/.test(text)) return void (await say("Send the token's address, its memeko link, or its $TICKER."));
    const token = await findToken(d, u, {ticker: text.replace(/^\$/, "")});
    if (!token) return;
    await clearPending(d.db, id);
    return openCard(d, u, {token, side: "b", amt: "", slip: u.slippage, w: u.n});
  }
  await clearPending(d.db, id);
  return menu(d, active);
}

/** A trading button ("t:…"). Always handled here, on or off. */
export async function onTradeTap(d: Deps, q: any, openAlerts: () => Promise<unknown>): Promise<void> {
  const answer = (text?: string) => d.tg.call("answerCallbackQuery", {callback_query_id: q.id, ...(text ? {text, show_alert: true} : {})});
  const id: number = q.from?.id;
  const me = String(id);
  // Only the owner, only in their own private chat.
  if (!id || String(q.message?.chat?.id ?? "") !== me) return void (await answer("Open a private chat with me to trade."));
  if (!tradeOn(d.env)) return void (await answer("Trading is not on right now."));
  let data: string = q.data;
  if (data === "t:back" || data === "t:re") {
    data = await backTo(d.db, me, data === "t:re").catch(() => "t:menu");
    await clearPending(d.db, id).catch(() => undefined);
    // A page that sends a message of its own takes the place of this one.
    if (sendsNew(data) && q.message?.message_id) await d.tg.call("deleteMessage", {chat_id: me, message_id: q.message.message_id});
  }
  if (data === "t:alerts") {
    await answer();
    await closeQuestions(d, id);
    return void (await openAlerts());
  }
  await guarded(d, me, async () => {
    await ensureTradeTables(d.db);
    const active = await userWallet(d.db, d.env, id, d.now);
    const on = q.message;
    // Using trading ends a question group setup still had open, so the next message can't land there.
    await d.db.prepare("DELETE FROM meta WHERE key = ?").bind(`sess:${id}`).run();
    const p = ui.unpack(data);
    if (p) {
      const {op, s} = p;
      // The card's own wallet, whatever is picked now: a trade does exactly what its card says.
      const u = s.w === active.n ? active : await getUser(d.db, id, s.w);
      if (!u) return void (await answer("I can't find that wallet. Open 👛 Wallet."));
      if (FLEET_OPS.includes(op)) return fleetOp(d, active, op, s, on, answer);
      if (op === "g") {
        if (!s.amt) return void (await answer("Pick an amount first."));
        await answer();
        return go(d, u, q, s);
      }
      await answer();
      // Another token or button: a number typed later must not change an older card.
      await clearPending(d.db, id);
      if (op === "o") return openCard(d, u, {...s, slip: u.slippage});
      if (op === "c") {
        if (s.slip !== u.slippage && ui.SLIPS.includes(s.slip)) await d.db.prepare("UPDATE trade_users SET slippage = ? WHERE user_id = ?").bind(s.slip, me).run();
        return redraw(d, u, on, s);
      }
      if (op === "w") {
        await useWallet(d.db, id, u.n);
        return redraw(d, u, on, s, true);
      }
      if (op === "r") return redraw(d, u, on, s, true);
      if (op === "x" || op === "y") {
        await setPending(d.db, id, {t: op === "x" ? "amount" : "slippage", state: ui.pack("c", s)}, d.now);
        return void (await d.tg.send(me, op === "y" ? "Send your slippage in %, like <b>3</b>." : s.side === "b" ? "Send how much <b>CORE</b> to spend, like <b>250</b>." : "Send how much of it to sell in %, like <b>30</b>.", {reply_markup: ui.backOnly}));
      }
      if (op === "p") {
        const [t, pos, bal, usd] = await Promise.all([ensureToken(d.db, d.client, s.token), positionOf(d.db, me, u.n, s.token), balances(d.client, u.address, s.token), usdNow(d)]);
        if (!t) return;
        const w = bal.tokens > 0n ? await quote(d, "sell", s.token, bal.tokens).catch(() => null) : null;
        const text = ui.pnlText(t, pos, w?.out ?? null, bal.tokens, usd);
        const markup = {inline_keyboard: [[{text: "⬅️ Back", callback_data: ui.pack("r", s)}, ui.MENU_BTN]]};
        // Stays on the same card, so the logo stays too.
        if (on.photo) await d.tg.call("editMessageCaption", {chat_id: me, message_id: on.message_id, caption: text, parse_mode: "HTML", reply_markup: markup});
        else await edit(d, me, on.message_id, text, markup);
      }
      return;
    }
    const u = active;
    if (isRemoveTap(data)) return onRemoveTap(d, u, data, on, answer);
    if (/^t:k[xzc]:/.test(data)) return onExportTap(d, u, data, on, answer);
    if (data.startsWith("t:au")) return onAutoTap(d, u, data, on, answer);
    if (data.startsWith("t:ad")) {
      await answer();
      return (await isOwner(d, id)) ? onAdminTap(d, u, data, on) : undefined;
    }
    if (data.startsWith("t:f")) return onFleetTap(d, u, data, on, answer);
    const wa = /^t:wa:(25|50|100)$/.exec(data);
    // The wallet is on the button, so the key shown is the one that was asked for.
    const k2 = /^t:key2(?::([1-9]\d?))?$/.exec(data);
    if (k2) {
      await answer();
      const w = await walletN(d, u, Number(k2[1] ?? 1));
      const name = await nameOf(d, w);
      const key = walletKey(d.env, w);
      const r = await d.tg.call<{message_id: number}>("sendMessage", {chat_id: me, text: `🔑 <b>Your private key</b>${name ? ` · ${name}` : ""}\n<tg-spoiler><code>${key}</code></tg-spoiler>\nWallet: ${w.address}\n\nTap to show, then save it somewhere safe. Anyone with this key can take your coins. Never share it, also not with us.\n\nThis message deletes itself in 1 minute.`, parse_mode: "HTML"});
      if (r.result?.message_id) await d.db.prepare("INSERT OR REPLACE INTO cleanup (chat_id, message_id, at) VALUES (?, ?, ?)").bind(me, r.result.message_id, (d.now ?? Date.now()) + 60_000).run();
      return;
    }
    await answer();
    if (data === "t:key") await visit(d.db, me, "t:key");
    if (data === "t:key") return show(d, me, on, `🔑 <b>Show your private key?</b>${(await nameOf(d, u)) && ` · ${ui.walletName(u.n)}`}\nAnyone who sees it can take your coins. Make sure nobody is looking at your screen.`, {inline_keyboard: [[{text: "Yes, show it", callback_data: `t:key2:${u.n}`}, {text: "Cancel", callback_data: "t:wal"}], ...((await walletsOf(d.db, me)).length > 1 ? [[{text: "📁 All my wallets in one file", callback_data: "t:kx:a"}]] : []), [ui.BACK, ui.MENU_BTN]]});
    const wok = /^t:wok(?::([0-9a-f]{8}))?$/.exec(data);
    if (wok) {
      const w = await getPending(d.db, id, d.now);
      // Only the newest question: its own button, once.
      if (w?.t !== "wok" || (w.k ?? "") !== (wok[1] ?? "")) return void (await d.tg.send(me, "That withdrawal is too old. Start again from 📤 Withdraw."));
      await clearPending(d.db, id);
      const from = await walletN(d, u, w.w ?? 1);
      const c = w.token ? await needCoin(d, from, w.token) : null;
      await run(d, from, `q:${q.id}`, "withdraw", "⏳ Sending…", (messageId) => {
        const o = {req: `q:${q.id}`, to: w.to, amount: BigInt(w.amount), messageId};
        return c ? withdrawToken(d, from, {...o, token: c.token, symbol: c.symbol, decimals: c.decimals}) : withdraw(d, from, o);
      });
      return;
    }
    if (wa || data === "t:wx") {
      const w = await getPending(d.db, id, d.now);
      // Also after a first choice: another amount can still be picked.
      if (w?.t !== "wamount" && w?.t !== "to" && w?.t !== "wok") return void (await d.tg.send(me, "That withdrawal is too old. Start again from 📤 Withdraw."));
      const from = await walletN(d, u, w.w ?? 1);
      const c = await needCoin(d, from, w.token);
      if (wa) return askTo(d, from, w.token, `${wa[1]}%`, on);
      await setPending(d.db, id, {t: "wamount", ...(w.token ? {token: w.token} : {}), w: from.n}, d.now);
      return void (await d.tg.send(me, `Send how much <b>${esc(c.symbol.slice(0, 16))}</b>, like <b>250</b>, or a part like <b>30%</b>.`, {reply_markup: ui.backOnly}));
    }
    const wl = /^t:wl:(\d{1,3}):([1-9]\d?)$/.exec(data);
    if (wl) return askToken(d, await walletN(d, u, Number(wl[2])), Number(wl[1]), on);
    const wc = /^t:wc:(core|[0-9a-f]{40}):([1-9]\d?)$/.exec(data);
    if (wc) return askHow(d, await walletN(d, u, Number(wc[2])), wc[1] === "core" ? undefined : `0x${wc[1]}`, on);
    if (data === "t:tp" || data === "t:tw" || data === "t:tb") {
      const w = await getPending(d.db, id, d.now);
      if ((w?.t !== "to" && w?.t !== "wok") || !w.amt) return void (await d.tg.send(me, "That withdrawal is too old. Start again from 📤 Withdraw."));
      if (data !== "t:tp") return askTo(d, await walletN(d, u, w.w ?? 1), w.token, w.amt, on, data === "t:tw");
      await setPending(d.db, id, {t: "to", amt: w.amt, ...(w.token ? {token: w.token} : {}), w: w.w}, d.now);
      return void (await d.tg.send(me, ui.PASTE, {reply_markup: ui.PASTE_REPLY}));
    }
    const to = /^t:to:([1-9]\d?)$/.exec(data);
    if (to) {
      const w = await getPending(d.db, id, d.now);
      if ((w?.t !== "to" && w?.t !== "wok") || !w.amt) return void (await d.tg.send(me, "That withdrawal is too old. Start again from 📤 Withdraw."));
      return onTyped(d, u, (await walletN(d, u, Number(to[1]))).address, {t: "to", amt: w.amt, ...(w.token ? {token: w.token} : {}), w: w.w});
    }
    await clearPending(d.db, id);
    const sl = /^t:sl:(\d+)$/.exec(data);
    if (sl && ui.SLIPS.includes(Number(sl[1]))) {
      u.slippage = Number(sl[1]);
      await d.db.prepare("UPDATE trade_users SET slippage = ? WHERE user_id = ?").bind(u.slippage, me).run();
    }
    if (sl || data === "t:set" || data === "t:help") await visit(d.db, me, sl ? "t:set" : data);
    if (sl || data === "t:set") return show(d, me, on, ui.settingsText(u.slippage, Number(feeBps(d.env))), ui.settingsButtons(u.slippage));
    if (data === "t:help") return show(d, me, on, ui.HELP, ui.HELP_BUTTONS);
    if (data === "t:buy") {
      await visit(d.db, me, "t:buy");
      await setPending(d.db, id, {t: "ca"}, d.now);
      return void (await d.tg.send(me, "Send me the <b>token address</b>, its <b>memeko link</b> or its <b>$TICKER</b>.", {reply_markup: {inline_keyboard: [[ui.BACK, ui.MENU_BTN]]}}));
    }
    if (data === "t:ref") return refer(d, u, on);
    if (data === "t:pos") return positions(d, u, on);
    if (data === "t:wal") return wallet(d, u, on);
    if (data === "t:wi") return askKey(d, u);
    const add = /^t:wn:([1-9]\d?)$/.exec(data);
    if (add) {
      await addWallet(d.db, d.env, id, Number(add[1]), d.now);
      return wallet(d, u, on);
    }
    const use = /^t:wu:([1-9]\d?)$/.exec(data);
    if (use) {
      const w = await walletN(d, u, Number(use[1]));
      await useWallet(d.db, id, w.n);
      return wallet(d, w, on);
    }
    if (data === "t:wd") return askWithdraw(d, u, on);
    if (data === "t:menu") return menu(d, u, on);
  });
}

/** Errors in trading end here. */
async function guarded(d: Deps, me: string, f: () => Promise<unknown>): Promise<true> {
  try {
    await f();
  } catch (e) {
    console.log("trade", String((e as Error)?.stack ?? e).slice(0, 500));
    await d.tg.send(me, `❌ ${plainError(e)}`, {reply_markup: {inline_keyboard: [[ui.STEP_BACK, ui.MENU_BTN]]}});
  }
  return true;
}

/** Every minute: finishes trades whose first run was cut off. Never sends a new trade. */
export async function tradeCron(d: Deps): Promise<void> {
  // Says why trading is off, without anything about the secret itself.
  const status = tradeOn(d.env) ? "on" : d.env.WALLET_SECRET ? "off: WALLET_SECRET is shorter than 32 characters" : "off: no WALLET_SECRET";
  if ((await getMeta(d.db, "trade:status"))?.value !== status) await setMeta(d.db, "trade:status", status);
  if (!tradeOn(d.env)) return;
  await ensureTradeTables(d.db);
  const mark = PRIVATE_COMMANDS.map((c) => `${c.command}: ${c.description}`).join("\n");
  if ((await getMeta(d.db, "trade:menu"))?.value !== mark) {
    const r = await d.tg.call("setMyCommands", {commands: PRIVATE_COMMANDS, scope: {type: "all_private_chats"}});
    if (r.ok) await setMeta(d.db, "trade:menu", mark);
  }
  await ownerMenu(d, PRIVATE_COMMANDS);
  await adminNews(d).catch((e) => console.log("admin news", String((e as Error)?.message ?? e).slice(0, 200)));
  await forgetGone(d);
  const now = d.now ?? Date.now();
  const stuck = (await d.db.prepare("SELECT * FROM trades WHERE status = 'new' AND job = '' AND created_at < ? LIMIT 20").bind(now - 100_000).all<Trade>()).results ?? [];
  for (const t of stuck) {
    const r = await d.db.prepare("UPDATE trades SET status = 'failed' WHERE id = ? AND status = 'new'").bind(t.id).run();
    if (r.meta?.changes && t.message_id) await edit(d, t.user_id, t.message_id, ui.resultText({...t, status: "failed"}), {inline_keyboard: [[ui.MENU_BTN]]});
  }
  const open = (await d.db.prepare("SELECT * FROM trades WHERE job = '' AND (status = 'sent' OR (status = 'done' AND fee_state = 'due')) ORDER BY id LIMIT 20").all<Trade>()).results ?? [];
  for (const t of open) {
    await withLock(d.db, t.user_id, async () => void (await finish(d, t, 0)), () => undefined).catch((e) => console.log("trade cron", t.id, String((e as Error)?.message ?? e).slice(0, 200)));
  }
  await referCron(d, (user, run) => withLock(d.db, user, run, () => undefined));
}
