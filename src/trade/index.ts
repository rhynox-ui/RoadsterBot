// Trading in the bot's private chat. A part of its own: its buttons all start with "t:", it has its own tables, and an
// error here is caught here, so buy alerts, raids, protection and the leaderboard never notice it.
import {isAddress as isRealAddress, parseEther} from "viem";
import {erc20Abi, isAddress} from "../chain";
import {getMeta, setMeta} from "../db";
import {coreUsd, ensureToken} from "../market";
import type {Telegram} from "../telegram";
import {balances, claimTap, feeBps, maxSend, openTrade, payFee, plainError, quote, settle, trade, tokenAbi, withdraw, withLock, type TradeDeps} from "./engine";
import {sendCard, tokenInfo} from "./info";
import {clearPending, ensureTradeTables, getPending, positionOf, setPending, tradedTokens, tradeOn, userWallet, walletKey, type Trade, type TradeUser} from "./store";
import * as ui from "./ui";

export {tradeOn} from "./store";
export type Deps = TradeDeps & {tg: Telegram};
type Hex = `0x${string}`;
/* eslint-disable @typescript-eslint/no-explicit-any */

const COMMANDS = new Set(["trade", "buy", "positions", "wallet", "withdraw"]);
/** The menu in the private chat once trading is on. */
export const PRIVATE_COMMANDS = [
  {command: "start", description: "Open Roadster Trade"},
  {command: "trade", description: "Buy and sell Core tokens"},
  {command: "positions", description: "Your tokens and profit"},
  {command: "wallet", description: "Your trading wallet"},
  {command: "withdraw", description: "Send CORE out"},
  {command: "add", description: "Group bot: buy alerts and raids"},
  {command: "leaderboard", description: "Top drivers in the Roadster game"},
  {command: "help", description: "How it works"},
];

const edit = (d: Deps, chat: string, id: number, text: string, markup?: unknown) =>
  d.tg.call("editMessageText", {chat_id: chat, message_id: id, text, parse_mode: "HTML", link_preview_options: {is_disabled: true}, ...(markup ? {reply_markup: markup} : {})});

/** Changes the message with the button; a card with a picture is replaced. */
async function show(d: Deps, chat: string, on: any, text: string, markup: ui.Markup) {
  if (on?.message_id && !on.photo) {
    const r = await edit(d, chat, on.message_id, text, markup);
    if (r.ok || /not modified/i.test(r.description ?? "")) return;
  }
  if (on?.message_id && on.photo) await d.tg.call("deleteMessage", {chat_id: chat, message_id: on.message_id});
  await d.tg.send(chat, text, {reply_markup: markup});
}

const usdNow = (d: Deps) => coreUsd(d.db, d.client).catch(() => null);

async function card(d: Deps, u: TradeUser, s: ui.State, fresh = false) {
  const info = await tokenInfo(d, s.token, fresh);
  if (!info) return null;
  const [bal, usd, pos] = await Promise.all([balances(d.client, u.address, s.token), usdNow(d), positionOf(d.db, u.user_id, s.token)]);
  const bps = Number(feeBps(d.env));
  const net = (v: bigint) => (v * BigInt(10_000 - bps)) / 10_000n;
  const size = s.side === "b" ? net(s.amt ? parseEther(s.amt) : 10n ** 18n) : (bal.tokens * BigInt(s.amt || "0")) / 100n;
  const [q, w] = await Promise.all([
    quote(d, s.side === "b" ? "buy" : "sell", s.token, size).catch(() => null),
    bal.tokens > 0n ? quote(d, "sell", s.token, bal.tokens).catch(() => null) : null,
  ]);
  const data: ui.CardData = {
    info, s, held: bal.tokens, core: bal.core, coreUsd: usd, feeBps: bps, pos, worth: w?.out ?? null,
    est: q ? {out: s.side === "b" ? q.out : net(q.out), name: q.name, impact: q.impact, over: !!q.max && q.out > q.max, tax: q.tax} : w ? {out: 0n, name: w.name, impact: 0, over: false, tax: w.tax} : null,
  };
  return {info, text: ui.cardText(data), markup: ui.cardButtons(info, s, d.env.MEMEKO_SITE, bal.tokens > 0n)};
}

async function openCard(d: Deps, u: TradeUser, s: ui.State) {
  const c = await card(d, u, s);
  if (!c) return void (await d.tg.send(u.user_id, "I can't read a token at that address on Core. Check it and try again.", {reply_markup: ui.MENU}));
  await sendCard(d, u.user_id, c.info, c.text, c.markup);
}

async function redraw(d: Deps, u: TradeUser, on: any, s: ui.State, fresh = false) {
  const c = await card(d, u, s, fresh);
  if (!c || !on?.message_id) return;
  if (on.photo) await d.tg.call("editMessageCaption", {chat_id: u.user_id, message_id: on.message_id, caption: c.text, parse_mode: "HTML", reply_markup: c.markup});
  else await edit(d, u.user_id, on.message_id, c.text, c.markup);
}

async function menu(d: Deps, u: TradeUser, on?: any) {
  const [bal, usd] = await Promise.all([d.client.getBalance({address: u.address}), usdNow(d)]);
  await show(d, u.user_id, on, ui.menuText(u.address, bal, usd), ui.MENU);
}
async function wallet(d: Deps, u: TradeUser, on?: any) {
  const [bal, usd] = await Promise.all([d.client.getBalance({address: u.address}), usdNow(d)]);
  await show(d, u.user_id, on, ui.walletText(u.address, bal, usd), ui.WALLET);
}

async function positions(d: Deps, u: TradeUser, on?: any) {
  const tokens = await tradedTokens(d.db, u.user_id);
  const [bal, usd, held] = await Promise.all([
    d.client.getBalance({address: u.address}),
    usdNow(d),
    tokens.length ? d.client.multicall({contracts: tokens.map((t) => ({address: t as Hex, abi: tokenAbi, functionName: "balanceOf" as const, args: [u.address] as const})), allowFailure: true}) : [],
  ]);
  const have = tokens.map((t, i) => ({t, n: held[i]?.status === "success" ? (held[i].result as bigint) : 0n})).filter((x) => x.n > 0n).slice(0, 10);
  const hs = await Promise.all(
    have.map(async ({t, n}): Promise<ui.Holding | null> => {
      const [info, q, pos] = await Promise.all([ensureToken(d.db, d.client, t), quote(d, "sell", t, n).catch(() => null), positionOf(d.db, u.user_id, t)]);
      return info ? {info, held: n, worth: q?.out ?? null, pos} : null;
    }),
  );
  const list = hs.filter((h): h is ui.Holding => h !== null);
  await show(d, u.user_id, on, ui.positionsText(list, bal, usd), ui.positionsButtons(list, u.slippage));
}

/** Waits for the chain, then tells the person and takes the fee. Safe to run twice for one trade. */
async function finish(d: Deps, t: Trade, waitMs: number): Promise<boolean> {
  const r = await settle(d, t, waitMs);
  if (r.state === "waiting") return false;
  if (r.mine) {
    const text = ui.resultText(r.trade);
    const markup = {inline_keyboard: [[...(t.token ? [{text: "↩️ Token", callback_data: ui.pack("o", {token: t.token, side: t.side === "buy" ? "s" : "b", amt: "", slip: 500})}] : []), {text: "📊 Positions", callback_data: "t:pos"}, ui.MENU_BTN]]};
    const e = t.message_id ? await edit(d, t.user_id, t.message_id, text, markup) : {ok: false};
    if (!e.ok) await d.tg.send(t.user_id, text, {reply_markup: markup});
  }
  if (r.state === "done") await payFee(d, r.trade).catch((e) => console.log("trade fee", t.id, String((e as Error)?.message ?? e).slice(0, 200)));
  return true;
}

/** One tap = at most one transaction: a lock per person, one record per tap, and the record comes before the send. */
async function run(d: Deps, u: TradeUser, req: string, side: Trade["side"], start: string, send: (messageId: number | null) => Promise<Trade>): Promise<boolean> {
  return withLock(
    d.db,
    u.user_id,
    async () => {
      if (await openTrade(d.db, u.user_id)) {
        await d.tg.send(u.user_id, "⏳ Your last trade is still confirming. Give it a moment.");
        return false;
      }
      if (!(await claimTap(d, req, u.user_id, side))) return false;
      const m = await d.tg.call<{message_id: number}>("sendMessage", {chat_id: u.user_id, text: start, parse_mode: "HTML"});
      const id = m.result?.message_id ?? null;
      if (id) await d.db.prepare("UPDATE trades SET message_id = ? WHERE req = ?").bind(id, req).run();
      let t: Trade;
      try {
        t = await send(id);
      } catch (e) {
        console.log("trade", side, String((e as Error)?.message ?? e).slice(0, 200));
        await d.db.prepare("UPDATE trades SET status = 'failed' WHERE req = ? AND status = 'new'").bind(req).run();
        const text = `❌ ${plainError(e)}`;
        if (id) await edit(d, u.user_id, id, text, {inline_keyboard: [[ui.MENU_BTN]]});
        else await d.tg.send(u.user_id, text);
        return false;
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
  const done = await run(d, u, `q:${q.id}`, buy ? "buy" : "sell", `⏳ ${buy ? `Buying with ${s.amt} CORE` : `Selling ${s.amt}%`}…`, (messageId) =>
    trade(d, u, {req: `q:${q.id}`, side: buy ? "buy" : "sell", token: s.token, symbol: t.symbol || "TOKEN", decimals: t.decimals, amount: size, slippage: s.slip, messageId}),
  );
  // The amount is cleared, so a second trade needs a new choice.
  if (done) await redraw(d, u, q.message, {...s, amt: ""}, true);
}

/** A private message. True when it was for trading; false leaves it to the rest of the bot. */
export async function onTradeMessage(d: Deps, m: any, c: {cmd: string; args: string[]} | null, setup: "waiting" | "open" | null): Promise<boolean> {
  const id: number = m.from.id;
  const me = String(id);
  if (!tradeOn(d.env)) {
    if (!c || !COMMANDS.has(c.cmd)) return false;
    await d.tg.send(me, "Trading isn't switched on yet. Please check back soon.\n\nFor buy alerts and raids in your group, send /add.");
    return true;
  }
  const text: string = (m.text ?? "").trim();
  const deep = c?.cmd === "start" ? /^b_(0x[0-9a-fA-F]{40})$/.exec(c.args[0] ?? "")?.[1] : undefined;
  // A plain /start opens trading; links with something behind /start (group setup, verify) go where they always went.
  const home = c?.cmd === "start" && !c.args.length;
  if (home) {
    try {
      await clearPending(d.db, id);
      await ensureTradeTables(d.db);
      const u = await userWallet(d.db, d.env, id, d.now);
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
  if (c?.cmd === "help") {
    await clearPending(d.db, id);
    await d.tg.send(me, ui.HELP, {reply_markup: ui.HELP_BUTTONS});
    return true;
  }
  if (c && !COMMANDS.has(c.cmd) && !deep) {
    await clearPending(d.db, id); // another command: forget what trading was asking for
    return false;
  }
  const pending = c ? null : await getPending(d.db, id, d.now);
  const ca = isAddress(text);
  if (!c && !pending && (!ca || setup === "waiting")) return false;
  return guarded(d, me, async () => {
    await ensureTradeTables(d.db);
    if (!c && !pending) {
      // Setting up a group and pasting an address: it could mean either, so ask.
      if (setup === "open") {
        await d.tg.send(me, "What should I do with this token?", {
          reply_markup: {inline_keyboard: [[{text: "💰 Trade it", callback_data: ui.pack("o", {token: text.toLowerCase(), side: "b", amt: "", slip: 500})}, {text: "🔔 Add buy alerts", callback_data: `ta:${text.toLowerCase()}`}]]},
        });
        return;
      }
      const u = await userWallet(d.db, d.env, id, d.now);
      return openCard(d, u, {token: text.toLowerCase(), side: "b", amt: "", slip: u.slippage});
    }
    const u = await userWallet(d.db, d.env, id, d.now);
    if (c) {
      await clearPending(d.db, id);
      const token = deep ?? c.args.find((a) => isAddress(a));
      if (token) return openCard(d, u, {token: token.toLowerCase(), side: "b", amt: "", slip: u.slippage});
      if (c.cmd === "positions") return positions(d, u);
      if (c.cmd === "wallet") return wallet(d, u);
      if (c.cmd === "withdraw") return askWithdraw(d, u);
      return menu(d, u);
    }
    return onTyped(d, u, text, pending!);
  });
}

async function askWithdraw(d: Deps, u: TradeUser) {
  await setPending(d.db, Number(u.user_id), {t: "to"}, d.now);
  await d.tg.send(u.user_id, "📤 <b>Withdraw CORE</b>\nSend me the address it should go to (Core network).", {reply_markup: {inline_keyboard: [[{text: "Cancel", callback_data: "t:menu"}]]}});
}

async function askConfirm(d: Deps, u: TradeUser, to: string, a: bigint) {
  const max = await maxSend(d, u);
  if (a <= 0n || a > max) return void (await d.tg.send(u.user_id, `You can send up to ${ui.core(max)}. Send a smaller number.`));
  await setPending(d.db, Number(u.user_id), {t: "wok", to, amount: String(a)}, d.now);
  await d.tg.send(u.user_id, ui.confirmText(a, to), {reply_markup: {inline_keyboard: [[{text: "✅ Yes, send it", callback_data: "t:wok"}, {text: "Cancel", callback_data: "t:menu"}]]}});
}

async function onTyped(d: Deps, u: TradeUser, text: string, p: NonNullable<Awaited<ReturnType<typeof getPending>>>) {
  const id = Number(u.user_id);
  const say = (t: string) => d.tg.send(u.user_id, t);
  if (p.t === "to") {
    if (!isAddress(text) || !isRealAddress(text)) return void (await say("That isn't a valid address. Copy it again from your wallet and send it here."));
    if (/^0x0{40}$/.test(text) || text.toLowerCase() === u.address.toLowerCase()) return void (await say("CORE can't be sent to that address. Send another one."));
    // CORE sent to a token contract is lost. Other contracts (a Safe wallet) are fine.
    if (await d.client.readContract({address: text as Hex, abi: erc20Abi, functionName: "totalSupply"}).then(() => true, () => false)) return void (await say("That is a token's address, not a wallet. Send a wallet address."));
    await setPending(d.db, id, {t: "wamount", to: text}, d.now);
    return void (await d.tg.send(u.user_id, ui.withdrawText(await maxSend(d, u), text), {reply_markup: ui.WITHDRAW}));
  }
  if (p.t === "wamount") {
    const v = ui.cleanAmount(text);
    if (!v) return void (await say("Send a number like <b>250</b>."));
    return askConfirm(d, u, p.to, parseEther(v));
  }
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
    if (!isAddress(text)) return void (await say("Send the token address. It starts with <b>0x</b>."));
    await clearPending(d.db, id);
    return openCard(d, u, {token: text.toLowerCase(), side: "b", amt: "", slip: u.slippage});
  }
  await clearPending(d.db, id);
  return menu(d, u);
}

/** A trading button ("t:…"). Always handled here, on or off. */
export async function onTradeTap(d: Deps, q: any, openAlerts: () => Promise<unknown>): Promise<void> {
  const answer = (text?: string) => d.tg.call("answerCallbackQuery", {callback_query_id: q.id, ...(text ? {text, show_alert: true} : {})});
  const id: number = q.from?.id;
  const me = String(id);
  // Only the owner, only in their own private chat.
  if (!id || String(q.message?.chat?.id ?? "") !== me) return void (await answer("Open a private chat with me to trade."));
  if (!tradeOn(d.env)) return void (await answer("Trading is not on right now."));
  const data: string = q.data;
  if (data === "t:alerts") {
    await answer();
    await clearPending(d.db, id);
    return void (await openAlerts());
  }
  await guarded(d, me, async () => {
    await ensureTradeTables(d.db);
    const u = await userWallet(d.db, d.env, id, d.now);
    const on = q.message;
    const p = ui.unpack(data);
    if (p) {
      const {op, s} = p;
      if (op === "g") {
        if (!s.amt) return void (await answer("Pick an amount first."));
        await answer();
        return go(d, u, q, s);
      }
      await answer();
      if (op === "o") return openCard(d, u, {...s, slip: u.slippage});
      if (op === "c") {
        if (s.slip !== u.slippage && ui.SLIPS.includes(s.slip)) await d.db.prepare("UPDATE trade_users SET slippage = ? WHERE user_id = ?").bind(s.slip, me).run();
        return redraw(d, u, on, s);
      }
      if (op === "r") return redraw(d, u, on, s, true);
      if (op === "x" || op === "y") {
        await setPending(d.db, id, {t: op === "x" ? "amount" : "slippage", state: ui.pack("c", s)}, d.now);
        return void (await d.tg.send(me, op === "y" ? "Send your slippage in %, like <b>3</b>." : s.side === "b" ? "Send how much <b>CORE</b> to spend, like <b>250</b>." : "Send how much of it to sell in %, like <b>30</b>."));
      }
      if (op === "p") {
        const [t, pos, bal, usd] = await Promise.all([ensureToken(d.db, d.client, s.token), positionOf(d.db, me, s.token), balances(d.client, u.address, s.token), usdNow(d)]);
        if (!t) return;
        const w = bal.tokens > 0n ? await quote(d, "sell", s.token, bal.tokens).catch(() => null) : null;
        const text = ui.pnlText(t, pos, w?.out ?? null, bal.tokens, usd);
        const markup = {inline_keyboard: [[{text: "↩️ Back", callback_data: ui.pack("r", s)}, ui.MENU_BTN]]};
        // Stays on the same card, so the logo stays too.
        if (on.photo) await d.tg.call("editMessageCaption", {chat_id: me, message_id: on.message_id, caption: text, parse_mode: "HTML", reply_markup: markup});
        else await edit(d, me, on.message_id, text, markup);
      }
      return;
    }
    const wa = /^t:wa:(25|50|100)$/.exec(data);
    if (data === "t:key2") {
      await answer();
      const key = walletKey(d.env, u);
      const r = await d.tg.call<{message_id: number}>("sendMessage", {chat_id: me, text: `🔑 <b>Your private key</b>\n<tg-spoiler><code>${key}</code></tg-spoiler>\n\nTap to show, then save it somewhere safe. Anyone with this key can take your coins. Never share it, also not with us.\n\nThis message deletes itself in 1 minute.`, parse_mode: "HTML"});
      if (r.result?.message_id) await d.db.prepare("INSERT OR REPLACE INTO cleanup (chat_id, message_id, at) VALUES (?, ?, ?)").bind(me, r.result.message_id, (d.now ?? Date.now()) + 60_000).run();
      return;
    }
    await answer();
    if (data === "t:key") return show(d, me, on, "🔑 <b>Show your private key?</b>\nAnyone who sees it can take your coins. Make sure nobody is looking at your screen.", {inline_keyboard: [[{text: "Yes, show it", callback_data: "t:key2"}, {text: "Cancel", callback_data: "t:wal"}]]});
    if (data === "t:wok") {
      const w = await getPending(d.db, id, d.now);
      if (w?.t !== "wok") return void (await d.tg.send(me, "That withdrawal is too old. Start again from 📤 Withdraw."));
      await clearPending(d.db, id);
      await run(d, u, `q:${q.id}`, "withdraw", "⏳ Sending…", (messageId) => withdraw(d, u, {req: `q:${q.id}`, to: w.to, amount: BigInt(w.amount), messageId}));
      return;
    }
    if (wa) {
      const w = await getPending(d.db, id, d.now);
      if (w?.t !== "wamount") return void (await d.tg.send(me, "That withdrawal is too old. Start again from 📤 Withdraw."));
      return askConfirm(d, u, w.to, ((await maxSend(d, u)) * BigInt(wa[1])) / 100n);
    }
    await clearPending(d.db, id);
    const sl = /^t:sl:(\d+)$/.exec(data);
    if (sl && ui.SLIPS.includes(Number(sl[1]))) {
      u.slippage = Number(sl[1]);
      await d.db.prepare("UPDATE trade_users SET slippage = ? WHERE user_id = ?").bind(u.slippage, me).run();
    }
    if (sl || data === "t:set") return show(d, me, on, ui.settingsText(u.slippage, Number(feeBps(d.env))), ui.settingsButtons(u.slippage));
    if (data === "t:help") return show(d, me, on, ui.HELP, ui.HELP_BUTTONS);
    if (data === "t:buy") {
      await setPending(d.db, id, {t: "ca"}, d.now);
      return void (await d.tg.send(me, "Send me the <b>token address</b> you want to trade."));
    }
    if (data === "t:pos") return positions(d, u, on);
    if (data === "t:wal") return wallet(d, u, on);
    if (data === "t:wd") return askWithdraw(d, u);
    if (data === "t:menu") return menu(d, u, on);
  });
}

/** Errors in trading end here. */
async function guarded(d: Deps, me: string, f: () => Promise<unknown>): Promise<true> {
  try {
    await f();
  } catch (e) {
    console.log("trade", String((e as Error)?.stack ?? e).slice(0, 500));
    await d.tg.send(me, `❌ ${plainError(e)}`, {reply_markup: {inline_keyboard: [[ui.MENU_BTN]]}});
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
  const mark = PRIVATE_COMMANDS.map((c) => c.command).join(",");
  if ((await getMeta(d.db, "trade:menu"))?.value !== mark) {
    const r = await d.tg.call("setMyCommands", {commands: PRIVATE_COMMANDS, scope: {type: "all_private_chats"}});
    if (r.ok) await setMeta(d.db, "trade:menu", mark);
  }
  const now = d.now ?? Date.now();
  const stuck = (await d.db.prepare("SELECT * FROM trades WHERE status = 'new' AND created_at < ? LIMIT 20").bind(now - 100_000).all<Trade>()).results ?? [];
  for (const t of stuck) {
    const r = await d.db.prepare("UPDATE trades SET status = 'failed' WHERE id = ? AND status = 'new'").bind(t.id).run();
    if (r.meta?.changes && t.message_id) await edit(d, t.user_id, t.message_id, ui.resultText({...t, status: "failed"}), {inline_keyboard: [[ui.MENU_BTN]]});
  }
  const open = (await d.db.prepare("SELECT * FROM trades WHERE status = 'sent' OR (status = 'done' AND fee_state = 'due') ORDER BY id LIMIT 20").all<Trade>()).results ?? [];
  for (const t of open) {
    await withLock(d.db, t.user_id, async () => void (await finish(d, t, 0)), () => undefined).catch((e) => console.log("trade cron", t.id, String((e as Error)?.message ?? e).slice(0, 200)));
  }
}
