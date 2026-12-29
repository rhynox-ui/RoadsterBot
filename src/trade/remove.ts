// Deleting wallets: one, the ticked ones, or the whole fleet. Three rules keep coins safe: a wallet with coins in it is
// left alone, nothing is deleted while an order runs, and a deleted wallet can be brought back for 30 days.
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
    "• A wallet with coins in it is not deleted. Withdraw first.",
    `• You can bring a deleted wallet back for ${KEEP_DAYS} days.`,
  ].join("\n");
  await show(d, u.user_id, on, text, {
    inline_keyboard: [
      ...ui.grid(ws.map((w) => ({text: `🗑 ${w.n}`, callback_data: `t:dn:${w.n}`})), 5),
      ...(more.length > 1 ? [[{text: `🗑 The whole fleet (${ranges(more.map((w) => w.n))})`, callback_data: "t:da"}], [{text: "🗑 Everything, Wallet 1 too: start fresh", callback_data: "t:dw"}]] : []),
      ...(gone.length ? [[{text: `♻️ Bring back a deleted wallet (${gone.length})`, callback_data: "t:dl"}]] : []),
      [ui.BACK, ui.MENU_BTN],
    ],
  });
}

/** The question before deleting: what goes, what stays and why. */
async function ask(d: Deps, u: TradeUser, ws: Wallet[], on: any) {
  const {full, free, core, held} = await look(d, u, ws);
  const what = (w: Wallet) => [...(core.get(w.n)! > DUST ? [ui.core(core.get(w.n)!)] : []), ...(held.has(w.n) ? ["tokens"] : [])].join(" + ");
  // Tokens sent in from outside, which nothing above knows. They don't stop anything: many are worthless gifts.
  const other: Held[] = free.length ? (await tokensOf(d, u, free.map((w) => w.address)).catch(() => ({held: []}))).held : [];
  const left = free.reduce((a, w) => a + core.get(w.n)!, 0n);
  const k = crypto.randomUUID().slice(0, 8);
  if (free.length) await d.db.prepare("INSERT OR REPLACE INTO meta (key, value, ts) VALUES (?, ?, ?)").bind(`walletdel:${u.user_id}`, JSON.stringify({k, ws: free}), d.now ?? Date.now()).run();
  const text = [
    free.length ? `🗑 <b>Delete ${count(free.length)}?</b>` : "🗑 <b>Nothing to delete yet</b>",
    ...free.map((w) => `• <b>${w.n}</b> · <code>${w.address}</code>`),
    ...(left > 0n ? ["", `They still hold ${ui.core(left)} together, too little to send. It stays on the chain.`] : []),
    ...(other.length ? ["", `⚠️ <b>Also in ${free.length === 1 ? "it" : "them"}:</b> ${other.slice(0, 10).map((h) => `${amount(ui.n18(h.n, h.decimals))} ${esc(h.symbol.slice(0, 16))}`).join(", ")}${other.length > 10 ? ` and ${other.length - 10} more` : ""}. Want to keep these? Withdraw them first.`] : []),
    ...(free.some((w) => w.n === 1) ? ["", "Wallet 1 is replaced by a <b>new, empty Wallet 1</b> with another address. Your referral link and the people you brought stay, and your earnings go to the new wallet. If you gave the old address to anyone, give them the new one."] : []),
    ...(full.length ? ["", `⚠️ <b>Not deleted, there are coins in ${full.length === 1 ? "it" : "them"}:</b>`, ...full.map((w) => `• <b>${w.n}</b>: ${what(w)}`), "Withdraw or sell first, then try again."] : []),
    ...(free.length
      ? ["", `⚠️ Save the keys first if you may ever need ${free.length === 1 ? "this wallet" : "these wallets"} again. I can bring ${free.length === 1 ? "it" : "them"} back for ${KEEP_DAYS} days. After that the key is gone for good.`, "Sent a token there that you don't see here? Withdraw it first."]
      : []),
  ].join("\n");
  await show(d, u.user_id, on, text, {
    inline_keyboard: [
      ...(free.length ? [[{text: `🗑 Yes, delete ${count(free.length)}`, callback_data: `t:dk:${k}`}], [{text: "🔑 Export keys first", callback_data: "t:kx:a"}]] : []),
      ...(full.length ? [[{text: "🚗 My fleet: withdraw or sell", callback_data: "t:f"}]] : []),
      [ui.BACK, {text: "Cancel", callback_data: "t:wal"}],
    ],
  });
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

async function remove(d: Deps, u: TradeUser, k: string) {
  const now = d.now ?? Date.now();
  // Taken away as it is read, so one "Yes" works once.
  const row = await d.db.prepare("DELETE FROM meta WHERE key = ? AND json_extract(value, '$.k') = ? RETURNING value, ts").bind(`walletdel:${u.user_id}`, k).first<{value: string; ts: number}>();
  if (!row || now - row.ts > ASK_MS) return d.tg.send(u.user_id, "That is too old. Start again from 👛 Wallet.", {reply_markup: ui.backOnly});
  const asked = (JSON.parse(row.value) as {ws: Wallet[]}).ws;
  const have = await walletsOf(d.db, u.user_id);
  const ws = asked.filter((a) => have.some((w) => w.n === a.n && w.address === a.address));
  // Coins may have come in since the question.
  const {full, free} = await look(d, u, ws);
  if (!free.length) return ask(d, u, ws, undefined);
  const stay = have.filter((w) => !free.some((f) => f.n === w.n)).map((w) => w.n);
  const next = free.some((w) => w.n === 1) ? await freshWallet(d.db, d.env) : null;
  const auto = await d.db.prepare("SELECT active, own, wallets FROM auto_buy WHERE user_id = ?").bind(u.user_id).first<{active: number; own: string; wallets: number}>();
  const own = auto?.own ? (JSON.parse(auto.own) as {n: number}[]).filter((i) => stay.includes(i.n)) : [];
  const bits = (auto?.wallets ?? 0) & stay.reduce((a, n) => a | (1 << (n - 1)), 0);
  const autoOn = auto?.active && (auto.own ? own.length : bits) ? 1 : 0;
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
    d.db.prepare("UPDATE auto_buy SET active = ?, own = ?, wallets = ? WHERE user_id = ?").bind(autoOn, own.length ? JSON.stringify(own) : "", bits, u.user_id),
    // Questions and orders that were waiting for a "Yes" may name a wallet that is gone.
    d.db.prepare("DELETE FROM meta WHERE key IN (?, ?)").bind(`tp:${u.user_id}`, `fleetgo:${u.user_id}`),
  ]);
  await visit(d.db, u.user_id, "t:wal");
  const text = [
    `✅ <b>${count(free.length)} deleted</b> (${ranges(free.map((w) => w.n))}). You have ${count(stay.length + (next ? 1 : 0))} now.`,
    ...(next ? ["", "🆕 <b>Your new Wallet 1</b>", `<code>${next.address}</code>`, "It is empty. Export its key and save it: 👛 Wallet → 🔑 Export key."] : []),
    ...(full.length ? [`⚠️ Not deleted, coins came in: ${ranges(full.map((w) => w.n))}.`] : []),
    ...(free.some((w) => w.n === u.n) ? ["", next ? "You trade with the <b>new Wallet 1</b> now." : "You trade with <b>Wallet 1</b> now."] : []),
    ...(auto?.active && !autoOn ? ["⚡ Auto buy is off now: it had no wallet left."] : []),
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

export const isRemoveTap = (data: string) => /^t:d(?:[aswl]?|n:\d{1,2}|k:[0-9a-f]{8}|r:\d{1,12}|z:\d{1,15})$/.test(data);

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
  const [op, v] = f.split(":");
  if (op === "k") return quiet(d, u, async () => remove(d, (await getUser(d.db, u.user_id, u.n)) ?? u, v));
  return quiet(d, u, () => bringBack(d, u, op === "r" ? (g) => g.id === Number(v) : (g) => g.deleted_at === Number(v)));
}

/** Every minute: the keys of wallets deleted more than 30 days ago go for good. */
export const forgetGone = (d: Deps) => d.db.prepare("DELETE FROM trade_gone WHERE deleted_at <= ?").bind((d.now ?? Date.now()) - KEEP_DAYS * DAY).run();
