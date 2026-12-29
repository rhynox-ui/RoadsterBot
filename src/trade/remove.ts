// Deleting wallets: one, the ticked ones, or the whole fleet. Three rules keep coins safe: a wallet with coins in it goes
// only after a warning of its own, nothing is deleted while an order runs, and a deleted wallet can be brought back for 30 days.
// There is always a wallet 1: it is the mother wallet and receives what people earn by referring. When it is deleted, a new
// empty one takes its place in the same step.
import {parseAbi, type Address} from "viem";
import {amount, esc} from "../format";
import {openTrade, withLock} from "./engine";
import {coreIn, count, openJob, ranges} from "./fleet";
import {tokensOf, type Held} from "./found";
import {visit} from "./nav";
import {show, type Deps} from "./screen";
import {freshWallet, getUser, MAX_WALLETS, maybeHeld, nextNumbers, TradeError, tradedTokens, walletsOf, type TradeUser} from "./store";
import * as ui from "./ui";

/* eslint-disable @typescript-eslint/no-explicit-any */

export const KEEP_DAYS = 30;
const DAY = 86_400_000;
/** What is left after withdrawing everything: too little to pay for sending it. */
const DUST = 10n ** 17n;
const ASK_MS = 10 * 60_000;
const balanceAbi = parseAbi(["function balanceOf(address) view returns (uint256)"]);
type Wallet = {n: number; address: Address};
interface Gone {
  id: number;
  n: number;
  address: Address;
  deleted_at: number;
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const goneOf = async (d: Deps, u: TradeUser) =>
  (await d.db.prepare("SELECT id, n, address, deleted_at FROM trade_gone WHERE user_id = ? AND deleted_at > ? ORDER BY deleted_at DESC, n LIMIT 40").bind(u.user_id, (d.now ?? Date.now()) - KEEP_DAYS * DAY).all<Gone>()).results ?? [];

/** Which of these wallets hold a token the bot knows. Throws when it can't be sure: "no answer" must never look like "empty". */
async function withTokens(d: Deps, u: TradeUser, ws: Wallet[]): Promise<Set<number>> {
  const [maybe, traded, known] = await Promise.all([maybeHeld(d.db, u.user_id), tradedTokens(d.db, u.user_id), d.db.prepare("SELECT address FROM tokens ORDER BY updated_at DESC LIMIT 400").all<{address: string}>()]);
  const tokens = [...new Set([...maybe, ...(known.results ?? []).map((t) => t.address)].map((t) => t.toLowerCase()))].filter((t) => /^0x[0-9a-f]{40}$/.test(t));
  const out = new Set<number>();
  if (!tokens.length || !ws.length) return out;
  const r = await d.client.multicall({contracts: ws.flatMap((w) => tokens.map((t) => ({address: t as Address, abi: balanceAbi, functionName: "balanceOf" as const, args: [w.address] as const}))), allowFailure: true, batchSize: 32_768});
  tokens.forEach((t, k) => {
    const got = ws.map((_, i) => r[i * tokens.length + k]);
    const bad = got.filter((g) => g?.status !== "success").length;
    // A broken token fails for every wallet. One that fails only here and there, or that they traded, is a lost answer.
    if (bad && (bad < ws.length || traded.includes(t))) throw new TradeError("I couldn't check what is in these wallets, so nothing was changed. Please try again.");
    got.forEach((g, i) => g?.status === "success" && (g.result as bigint) > 0n && out.add(ws[i].n));
  });
  if (r.every((g) => g.status !== "success")) throw new TradeError("I couldn't check what is in these wallets, so nothing was changed. Please try again.");
  return out;
}

async function look(d: Deps, u: TradeUser, ws: Wallet[]) {
  const [core, held] = await Promise.all([coreIn(d.client, ws), withTokens(d, u, ws)]);
  const full = ws.filter((w, i) => core[i] > DUST || held.has(w.n));
  const free = ws.filter((w) => !full.includes(w));
  return {full, free, core: new Map(ws.map((w, i) => [w.n, core[i]])), held};
}

/** "🗑 Delete wallet": pick one, or all. */
async function pick(d: Deps, u: TradeUser, on: any) {
  await visit(d.db, u.user_id, "t:d");
  const [ws, gone] = await Promise.all([walletsOf(d.db, u.user_id), goneOf(d, u)]);
  const more = ws.filter((w) => w.n > 1);
  const text = [
    "🗑 <b>Delete wallets</b>",
    more.length > 1 ? "Tap one wallet, or delete the whole fleet. I ask again before anything is deleted." : "Tap the wallet to delete. I ask again before anything is deleted.",
    "",
    "• If you delete Wallet 1, you get a new, empty Wallet 1 in its place. Your referral link stays the same, and your earnings go to the new wallet.",
    "• Coins in it? I show you what is inside and warn you first. Then it is your choice.",
    "• Somebody else has your key? Tap 🆕 New Wallet 1 now. It works with coins in it too.",
    `• You can bring a deleted wallet back for ${KEEP_DAYS} days.`,
  ].join("\n");
  await show(d, u.user_id, on, text, {
    inline_keyboard: [
      ...ui.grid(ws.map((w) => ({text: `🗑 ${w.n}`, callback_data: `t:dn:${w.n}`})), 5),
      ...(more.length > 1 ? [[{text: `🗑 The whole fleet (${ranges(more.map((w) => w.n))})`, callback_data: "t:da"}], [{text: "🗑 Everything, Wallet 1 too: start fresh", callback_data: "t:dw"}]] : []),
      [{text: "🆕 New Wallet 1 now (key not safe?)", callback_data: "t:dq"}],
      ...(gone.length ? [[{text: `♻️ Bring back a deleted wallet (${gone.length})`, callback_data: "t:dl"}]] : []),
      [ui.BACK, ui.MENU_BTN],
    ],
  });
}

/** The question before deleting: what goes, what stays and why. `force`: also wallets with coins in them, after a warning. */
async function ask(d: Deps, u: TradeUser, ws: Wallet[], on: any, force = false) {
  const {full, free: empty, core, held} = await look(d, u, ws);
  const go = force ? ws : empty;
  const it = (n: number, one: string, more: string) => (n === 1 ? one : more);
  const what = (w: Wallet) => [...(core.get(w.n)! > DUST ? [ui.core(core.get(w.n)!)] : []), ...(held.has(w.n) ? ["tokens"] : [])].join(" + ");
  // Tokens sent in from outside, which nothing above knows. They don't stop anything: many are worthless gifts.
  const other: Held[] = go.length ? (await tokensOf(d, u, go.map((w) => w.address)).catch(() => ({held: []}))).held : [];
  const left = empty.reduce((a, w) => a + core.get(w.n)!, 0n);
  const k = crypto.randomUUID().slice(0, 8);
  await d.db.prepare("INSERT OR REPLACE INTO meta (key, value, ts) VALUES (?, ?, ?)").bind(`walletdel:${u.user_id}`, JSON.stringify({k, ws: go, all: ws, force}), d.now ?? Date.now()).run();
  const coins = force && full.length > 0;
  const text = [
    go.length ? `🗑 <b>Delete ${count(go.length)}${coins ? it(full.length, " with coins in it", ", some with coins in them") : ""}?</b>` : `⚠️ <b>There are coins in ${it(full.length, "this wallet", "these wallets")}</b>`,
    ...go.map((w) => `• <b>${w.n}</b> · <code>${w.address}</code>${coins && what(w) ? `\n   💰 ${what(w)}` : ""}`),
    ...(!force && left > 0n ? ["", `They still hold ${ui.core(left)} together, too little to send. It stays on the chain.`] : []),
    ...(other.length ? ["", `⚠️ <b>Tokens in ${it(go.length, "it", "them")}:</b> ${other.slice(0, 10).map((h) => `${amount(ui.n18(h.n, h.decimals))} ${esc(h.symbol.slice(0, 16))}`).join(", ")}${other.length > 10 ? ` and ${other.length - 10} more` : ""}. Want to keep these? Withdraw them first.`] : []),
    ...(coins ? ["", `🚨 <b>You lose the coins too.</b> After ${KEEP_DAYS} days nobody can get them back, also not the Roadster team. Only a key you exported yourself still opens the wallet.`] : []),
    ...(go.some((w) => w.n === 1) ? ["", "Wallet 1 is replaced by a <b>new, empty Wallet 1</b> with another address. Your referral link and the people you brought stay, and your earnings go to the new wallet. If you gave the old address to anyone, give them the new one."] : []),
    ...(!force && full.length ? ["", ...(go.length ? [`⚠️ <b>Not deleted, there are coins in ${it(full.length, "it", "them")}:</b>`] : []), ...full.map((w) => `• <b>${w.n}</b>: ${what(w)}`), "Withdraw or sell first. Or delete with the coins: that is your choice."] : []),
    ...(go.length
      ? ["", `⚠️ Save the keys first if you may ever need ${it(go.length, "this wallet", "these wallets")} again. I can bring ${it(go.length, "it", "them")} back for ${KEEP_DAYS} days. After that the key is gone for good.`, "Sent a token there that you don't see here? Withdraw it first."]
      : []),
  ].join("\n");
  await show(d, u.user_id, on, text, {
    inline_keyboard: [
      ...(go.length ? [[{text: `🗑 Yes, delete ${count(go.length)}${coins ? " and the coins" : ""}`, callback_data: `t:dk:${k}`}], [{text: "🔑 Export keys first", callback_data: "t:kx:a"}]] : []),
      ...(!force && full.length ? [[{text: ws.length === 1 ? "🗑 Delete it with the coins" : `🗑 Delete all ${ws.length}, with the coins`, callback_data: `t:dh:${k}`}]] : []),
      ...(full.some((w) => w.n === 1) ? [[{text: "🆕 New Wallet 1 now, keep the old one", callback_data: "t:dq"}]] : []),
      ...(full.length ? [[{text: "📤 Withdraw first", callback_data: ws.length === 1 ? `t:wl:0:${ws[0].n}` : "t:f"}]] : []),
      [ui.BACK, {text: "Cancel", callback_data: "t:wal"}],
    ],
  });
}

/** "Delete with the coins": the same wallets again, now with the warning. */
async function askForce(d: Deps, u: TradeUser, k: string, on: any) {
  const row = await d.db.prepare("SELECT value, ts FROM meta WHERE key = ? AND json_extract(value, '$.k') = ?").bind(`walletdel:${u.user_id}`, k).first<{value: string; ts: number}>();
  if (!row || (d.now ?? Date.now()) - row.ts > ASK_MS) return d.tg.send(u.user_id, "That is too old. Start again from 👛 Wallet.", {reply_markup: ui.backOnly});
  return ask(d, u, (JSON.parse(row.value) as {all: Wallet[]}).all, on, true);
}

const BUSY = "⏳ An order is still going through, so nothing was changed. Try again in a moment.";
/** Changes wallets only while nothing is being sent. */
const quiet = (d: Deps, u: TradeUser, run: () => Promise<unknown>) =>
  withLock<unknown>(
    d.db,
    u.user_id,
    async () => ((await openTrade(d.db, u.user_id)) || (await openJob(d.db, u.user_id)) || (await feesDue(d, u)) || (await earningsComing(d, u)) ? d.tg.send(u.user_id, BUSY, {reply_markup: ui.backOnly}) : run()),
    () => d.tg.send(u.user_id, BUSY, {reply_markup: ui.backOnly}),
  );
/** Fees and referral shares are paid from the wallet that traded, right after the trade. */
const feesDue = (d: Deps, u: TradeUser) =>
  d.db.prepare("SELECT 1 AS x FROM trades WHERE user_id = ? AND w > 0 AND status = 'done' AND (fee_state = 'due' OR ref_state IN ('due', 'sent')) AND created_at > ? LIMIT 1").bind(u.user_id, (d.now ?? Date.now()) - 5 * 60_000).first();

/** Referral earnings on their way to wallet 1 right now. */
const earningsComing = (d: Deps, u: TradeUser) => d.db.prepare("SELECT 1 AS x FROM trades WHERE ref_by = ? AND ref_state = 'sent' AND ref_at > ? LIMIT 1").bind(u.user_id, (d.now ?? Date.now()) - 5 * 60_000).first();

const GONE_FROM = {
  one: "INSERT INTO trade_gone (user_id, n, address, enc, created_at, deleted_at) SELECT user_id, 1, address, enc, created_at, ?4 FROM trade_users WHERE user_id = ?1 AND ?2 = 1 AND address = ?3",
  more: "INSERT INTO trade_gone (user_id, n, address, enc, created_at, deleted_at) SELECT user_id, n, address, enc, created_at, ?4 FROM trade_wallets WHERE user_id = ?1 AND n = ?2 AND address = ?3",
};

/** Auto buy with only these wallets left, and no question still waiting that may name another one. */
async function autoWith(d: Deps, u: TradeUser, stay: number[]) {
  const auto = await d.db.prepare("SELECT active, own, wallets FROM auto_buy WHERE user_id = ?").bind(u.user_id).first<{active: number; own: string; wallets: number}>();
  const own = auto?.own ? (JSON.parse(auto.own) as {n: number}[]).filter((i) => stay.includes(i.n)) : [];
  const bits = (auto?.wallets ?? 0) & stay.reduce((a, n) => a | (1 << (n - 1)), 0);
  const on = auto?.active && (auto.own ? own.length : bits) ? 1 : 0;
  return {
    stopped: !!auto?.active && !on,
    save: [
      d.db.prepare("UPDATE auto_buy SET active = ?, own = ?, wallets = ? WHERE user_id = ?").bind(on, own.length ? JSON.stringify(own) : "", bits, u.user_id),
      d.db.prepare("DELETE FROM meta WHERE key IN (?, ?)").bind(`tp:${u.user_id}`, `fleetgo:${u.user_id}`),
    ],
  };
}

/**
 * "New Wallet 1 now": for a key that somebody else may have. Works with coins in it, so nobody can keep a person on a
 * wallet by sending coins there. The old one moves to a free number, where its coins can be taken out.
 */
async function askNew(d: Deps, u: TradeUser, on: any) {
  await visit(d.db, u.user_id, "t:dq");
  const ws = await walletsOf(d.db, u.user_id);
  const to = nextNumbers(ws.map((w) => w.n), 1)[0];
  if (!to) return show(d, u.user_id, on, `🆕 <b>New Wallet 1</b>\nYou have ${MAX_WALLETS} wallets, the most there can be. Delete an empty one first, then tap this again.`, {inline_keyboard: [[{text: "🗑 Delete wallet", callback_data: "t:d"}], [ui.BACK, ui.MENU_BTN]]});
  const k = crypto.randomUUID().slice(0, 8);
  await d.db.prepare("INSERT OR REPLACE INTO meta (key, value, ts) VALUES (?, ?, ?)").bind(`walletnew:${u.user_id}`, JSON.stringify({k, address: ws[0].address}), d.now ?? Date.now()).run();
  const text = [
    "🆕 <b>Get a new Wallet 1?</b>",
    "Use this if somebody else may have your key, or if you want to start fresh.",
    "",
    "• You get a new Wallet 1 with a new key.",
    "• Your referral link and the people you brought stay. Your earnings go to the new wallet.",
    `• The old one becomes <b>Wallet ${to}</b>, with everything in it: <code>${ws[0].address}</code>`,
    "",
    "⚠️ If somebody has the old key, they can take its coins at any time. Move them out right after this.",
  ].join("\n");
  await show(d, u.user_id, on, text, {inline_keyboard: [[{text: "🆕 Yes, new Wallet 1", callback_data: `t:dj:${k}`}], [ui.BACK, {text: "Cancel", callback_data: "t:wal"}]]});
}

async function makeNew(d: Deps, u: TradeUser, k: string) {
  const now = d.now ?? Date.now();
  const row = await d.db.prepare("DELETE FROM meta WHERE key = ? AND json_extract(value, '$.k') = ? RETURNING value, ts").bind(`walletnew:${u.user_id}`, k).first<{value: string; ts: number}>();
  const ws = await walletsOf(d.db, u.user_id);
  const old = ws[0];
  const to = nextNumbers(ws.map((w) => w.n), 1)[0];
  if (!row || now - row.ts > ASK_MS || !to || (JSON.parse(row.value) as {address: string}).address !== old.address) return d.tg.send(u.user_id, "That is too old. Start again from 👛 Wallet.", {reply_markup: ui.backOnly});
  const next = await freshWallet(d.db, d.env);
  const auto = await autoWith(d, u, ws.map((w) => w.n).filter((n) => n > 1));
  await d.db.batch([
    d.db.prepare("INSERT INTO trade_wallets (user_id, n, address, enc, created_at) SELECT user_id, ?2, address, enc, created_at FROM trade_users WHERE user_id = ?1 AND address = ?3").bind(u.user_id, to, old.address),
    d.db.prepare("UPDATE trade_users SET address = ?, enc = ? WHERE user_id = ? AND address = ?").bind(next.address, next.enc, u.user_id, old.address),
    d.db.prepare("UPDATE trades SET w = ? WHERE user_id = ? AND w = 1").bind(to, u.user_id),
    d.db.prepare("DELETE FROM fleet_sel WHERE user_id = ? AND n = 1").bind(u.user_id),
    d.db.prepare("DELETE FROM trade_active WHERE user_id = ? AND n = 1").bind(u.user_id),
    ...auto.save,
  ]);
  await visit(d.db, u.user_id, "t:wal");
  const text = [
    "🆕 <b>Your new Wallet 1</b>",
    `<code>${next.address}</code>`,
    "It is empty. Export its key and save it: 👛 Wallet → 🔑 Export key.",
    "",
    `The old one is <b>Wallet ${to}</b> now. Move what is in it with the buttons here. When it is empty you can delete it.`,
    ...(auto.stopped ? ["", "⚡ Auto buy is off now: it used the old wallet."] : []),
  ].join("\n");
  // Tokens first: sending them needs a little CORE.
  return d.tg.send(u.user_id, text, {reply_markup: {inline_keyboard: [[{text: `🪙 1. Move the tokens of Wallet ${to}`, callback_data: `t:wl:0:${to}`}], [{text: "💸 2. Move its CORE", callback_data: `t:wc:core:${to}`}], [{text: "👛 Wallet", callback_data: "t:wal"}, ui.MENU_BTN]]}});
}

async function remove(d: Deps, u: TradeUser, k: string) {
  const now = d.now ?? Date.now();
  // Taken away as it is read, so one "Yes" works once.
  const row = await d.db.prepare("DELETE FROM meta WHERE key = ? AND json_extract(value, '$.k') = ? RETURNING value, ts").bind(`walletdel:${u.user_id}`, k).first<{value: string; ts: number}>();
  if (!row || now - row.ts > ASK_MS) return d.tg.send(u.user_id, "That is too old. Start again from 👛 Wallet.", {reply_markup: ui.backOnly});
  const {ws: asked, force} = JSON.parse(row.value) as {ws: Wallet[]; force: boolean};
  const have = await walletsOf(d.db, u.user_id);
  const ws = asked.filter((a) => have.some((w) => w.n === a.n && w.address === a.address));
  if (!ws.length) return d.tg.send(u.user_id, "I can't find that wallet. Open 👛 Wallet.", {reply_markup: ui.backOnly});
  // Coins may have come in since the question. With "and the coins" that was their choice.
  const {full, free} = force ? {full: [], free: ws} : await look(d, u, ws);
  if (!free.length) return ask(d, u, ws, undefined);
  const stay = have.filter((w) => !free.some((f) => f.n === w.n)).map((w) => w.n);
  const next = free.some((w) => w.n === 1) ? await freshWallet(d.db, d.env) : null;
  const auto = await autoWith(d, u, stay);
  // All or nothing. A new wallet may get an old number, so nothing of the old one may stay under it.
  await d.db.batch([
    ...free.flatMap((w) => [
      d.db.prepare(w.n === 1 ? GONE_FROM.one : GONE_FROM.more).bind(u.user_id, w.n, w.address, now),
      d.db.prepare("UPDATE trades SET w = -(SELECT MAX(id) FROM trade_gone WHERE user_id = ?1 AND address = ?3) WHERE user_id = ?1 AND w = ?2").bind(u.user_id, w.n, w.address),
      w.n === 1
        ? d.db.prepare("UPDATE trade_users SET address = ?, enc = ? WHERE user_id = ? AND address = ?").bind(next!.address, next!.enc, u.user_id, w.address)
        : d.db.prepare("DELETE FROM trade_wallets WHERE user_id = ? AND n = ? AND address = ?").bind(u.user_id, w.n, w.address),
      d.db.prepare("DELETE FROM fleet_sel WHERE user_id = ? AND n = ?").bind(u.user_id, w.n),
      d.db.prepare("DELETE FROM trade_active WHERE user_id = ? AND n = ?").bind(u.user_id, w.n),
    ]),
    ...auto.save,
  ]);
  await visit(d.db, u.user_id, "t:wal");
  const text = [
    `✅ <b>${count(free.length)} deleted</b> (${ranges(free.map((w) => w.n))}). You have ${count(stay.length + (next ? 1 : 0))} now.`,
    ...(next ? ["", "🆕 <b>Your new Wallet 1</b>", `<code>${next.address}</code>`, "It is empty. Export its key and save it: 👛 Wallet → 🔑 Export key."] : []),
    ...(full.length ? [`⚠️ Not deleted, coins came in: ${ranges(full.map((w) => w.n))}.`] : []),
    ...(free.some((w) => w.n === u.n) ? ["", next ? "You trade with the <b>new Wallet 1</b> now." : "You trade with <b>Wallet 1</b> now."] : []),
    ...(auto.stopped ? ["⚡ Auto buy is off now: it had no wallet left."] : []),
    "",
    `Changed your mind? You can bring ${free.length === 1 ? "it" : "them"} back for ${KEEP_DAYS} days: 👛 Wallet → 🗑 Delete wallet. Don't send coins to a deleted wallet.`,
  ].join("\n");
  return d.tg.send(u.user_id, text, {reply_markup: {inline_keyboard: [[{text: "↩️ Undo", callback_data: `t:dz:${now}`}, {text: "👛 Wallet", callback_data: "t:wal"}, ui.MENU_BTN]]}});
}

/** The deleted wallets that can still come back. */
async function list(d: Deps, u: TradeUser, on: any) {
  await visit(d.db, u.user_id, "t:dl");
  const gone = await goneOf(d, u);
  const days = (g: Gone) => Math.max(1, Math.ceil((g.deleted_at + KEEP_DAYS * DAY - (d.now ?? Date.now())) / DAY));
  const text = gone.length ? ["♻️ <b>Deleted wallets</b>", "Tap one to bring it back.", "", ...gone.map((g, i) => `<b>${i + 1}.</b> was ${g.n} · <code>${short(g.address)}</code> · ${days(g)} day${days(g) === 1 ? "" : "s"} left`)].join("\n") : "♻️ No deleted wallets to bring back.";
  await show(d, u.user_id, on, text, {inline_keyboard: [...ui.grid(gone.map((g, i) => ({text: `♻️ ${i + 1}`, callback_data: `t:dr:${g.id}`})), 5), [ui.BACK, ui.MENU_BTN]]});
}

async function bringBack(d: Deps, u: TradeUser, which: (g: Gone) => boolean) {
  const gone = (await goneOf(d, u)).filter(which);
  if (!gone.length) return d.tg.send(u.user_id, "That wallet is already back, or its time is over.", {reply_markup: ui.backOnly});
  const have = await walletsOf(d.db, u.user_id);
  const back: number[] = [];
  const same: number[] = [];
  let full = 0;
  const taken = have.map((w) => w.n);
  const steps: D1PreparedStatement[] = [];
  // Wallet 1 goes back to its own place when the one there now was never used. That one is kept as a deleted wallet.
  const one = have.find((w) => w.n === 1)!;
  const unused = async () => {
    if (await d.db.prepare("SELECT 1 AS x FROM trades WHERE user_id = ? AND w = 1 LIMIT 1").bind(u.user_id).first()) return false;
    return (await look(d, u, [one])).free.length > 0;
  };
  for (const g of gone) {
    if (g.n === 1 && !back.includes(1) && !have.some((w) => w.address === g.address) && (await unused())) {
      steps.push(
        d.db.prepare(GONE_FROM.one).bind(u.user_id, 1, one.address, d.now ?? Date.now()),
        // Fails, and all of this with it, if wallet 1 or the deleted one changed in the meantime.
        d.db.prepare("UPDATE trade_users SET address = (SELECT address FROM trade_gone WHERE id = ?1 AND user_id = ?2), enc = (SELECT enc FROM trade_gone WHERE id = ?1 AND user_id = ?2 AND ?3 = trade_users.address) WHERE user_id = ?2").bind(g.id, u.user_id, one.address),
        d.db.prepare("UPDATE trades SET w = 1 WHERE user_id = ? AND w = ?").bind(u.user_id, -g.id),
        d.db.prepare("DELETE FROM trade_gone WHERE id = ? AND user_id = ?").bind(g.id, u.user_id),
      );
      back.push(1);
      continue;
    }
    // Imported again in the meantime: it is here already, only its history was missing.
    const now = have.find((w) => w.address === g.address)?.n;
    const n = now ?? (taken.includes(g.n) ? nextNumbers(taken, 1)[0] : taken.length < MAX_WALLETS ? g.n : undefined);
    if (!n) {
      full++;
      continue;
    }
    // Without "OR IGNORE": if the number was just taken, all of this fails and the key stays where it is.
    if (now === undefined) steps.push(d.db.prepare("INSERT INTO trade_wallets (user_id, n, address, enc, created_at) SELECT user_id, ?, address, enc, created_at FROM trade_gone WHERE id = ? AND user_id = ?").bind(n, g.id, u.user_id));
    steps.push(d.db.prepare("UPDATE trades SET w = ? WHERE user_id = ? AND w = ?").bind(n, u.user_id, -g.id), d.db.prepare("DELETE FROM trade_gone WHERE id = ? AND user_id = ?").bind(g.id, u.user_id));
    if (now === undefined) taken.push(n);
    (now === undefined ? back : same).push(n);
  }
  if (steps.length) await d.db.batch(steps);
  const text = [
    ...(back.length ? [`♻️ <b>${count(back.length)} back</b>: ${ranges(back)}`] : []),
    ...(same.length ? [`You already have: ${ranges(same)}`] : []),
    ...(full ? [`⚠️ ${count(full)} can't come back now: you have ${MAX_WALLETS}, the most there can be. Delete one first.`] : []),
  ].join("\n");
  return d.tg.send(u.user_id, text, {reply_markup: {inline_keyboard: [[{text: "👛 Wallet", callback_data: "t:wal"}, {text: "🚗 My fleet", callback_data: "t:f"}, ui.MENU_BTN]]}});
}

export const isRemoveTap = (data: string) => /^t:d(?:[aswlq]?|n:\d{1,2}|[kjh]:[0-9a-f]{8}|r:\d{1,12}|z:\d{1,15})$/.test(data);

/** Buttons "t:d…". */
export async function onRemoveTap(d: Deps, u: TradeUser, data: string, on: any, answer: (text?: string) => Promise<unknown>): Promise<unknown> {
  const f = data.slice(3);
  const all = await walletsOf(d.db, u.user_id);
  if (f === "a" || f === "w" || f === "s" || f.startsWith("n:")) {
    const sel = f === "s" ? ((await d.db.prepare("SELECT n FROM fleet_sel WHERE user_id = ?").bind(u.user_id).all<{n: number}>()).results ?? []).map((r) => r.n) : f === "a" || f === "w" ? all.map((w) => w.n).filter((n) => n > 1 || f === "w") : [Number(f.slice(2))];
    const ws = all.filter((w) => sel.includes(w.n));
    if (!ws.length) return answer(f === "s" ? "Tick the wallets first, or tap ✅ Select all." : "I can't find that wallet. Open 👛 Wallet.");
    await answer();
    await visit(d.db, u.user_id, data);
    return ask(d, u, ws, on);
  }
  await answer();
  if (f === "") return pick(d, u, on);
  if (f === "l") return list(d, u, on);
  if (f === "q") return askNew(d, u, on);
  const [op, v] = f.split(":");
  if (op === "h") return askForce(d, u, v, on);
  if (op === "j") return quiet(d, u, () => makeNew(d, u, v));
  if (op === "k") return quiet(d, u, async () => remove(d, (await getUser(d.db, u.user_id, u.n)) ?? u, v));
  return quiet(d, u, () => bringBack(d, u, op === "r" ? (g) => g.id === Number(v) : (g) => g.deleted_at === Number(v)));
}

/** Every minute: the keys of wallets deleted more than 30 days ago go for good. */
export const forgetGone = (d: Deps) => d.db.prepare("DELETE FROM trade_gone WHERE deleted_at <= ?").bind((d.now ?? Date.now()) - KEEP_DAYS * DAY).run();
