// /admin: the bot's numbers, for the owner only. It shows totals, never whose wallet or trade it is, and it can't change or send anything.
// The owner is the Telegram id saved as "admin:id" in the bot's database (never in the code: it is public). Without one it is whoever
// created the project's group, asked from Telegram every time.
import {getMeta, setMeta} from "../db";
import {amount, esc, short} from "../format";
import {FEE_WALLET, PAIR_SWAP} from "./engine";
import {coreIn} from "./fleet";
import {show, usdNow, type Deps} from "./screen";
import * as ui from "./ui";

/* eslint-disable @typescript-eslint/no-explicit-any */
const DAY = 86_400_000;
/** Wallets asked about in one question. */
const PART = 200;

const homeOf = async (d: Deps) => (await getMeta(d.db, "news:home"))?.value || null;

const savedOwner = async (d: Deps) => Number((await getMeta(d.db, "admin:id"))?.value) || null;

export async function isOwner(d: Deps, id: number): Promise<boolean> {
  const saved = await savedOwner(d);
  if (saved) return saved === id;
  const home = await homeOf(d);
  if (!home) return false;
  const r = await d.tg.call<{status: string}>("getChatMember", {chat_id: home, user_id: id});
  return r.ok && r.result?.status === "creator";
}

/** The owner's own menu also lists /admin. Looked at once a day, or when the menu changes. */
export async function ownerMenu(d: Deps, commands: {command: string; description: string}[]): Promise<void> {
  const now = d.now ?? Date.now();
  const own = await savedOwner(d);
  const mark = `${own ?? ""}|` + commands.map((c) => `${c.command}: ${c.description}`).join("\n");
  const saved = await getMeta(d.db, "admin:menu");
  if (saved && now - saved.ts < DAY && saved.value === mark) return;
  const home = await homeOf(d);
  if (!home) return;
  const all = await d.tg.call<{status: string; user: {id: number}}[]>("getChatAdministrators", {chat_id: home});
  const creator = all.result?.find((a) => a.status === "creator")?.user.id;
  const owner = own ?? creator;
  if (creator && creator !== owner) await d.tg.call("deleteMyCommands", {scope: {type: "chat", chat_id: creator}});
  if (owner) await d.tg.call("setMyCommands", {commands: [...commands, {command: "admin", description: "Only you: the bot's numbers"}], scope: {type: "chat", chat_id: owner}});
  await setMeta(d.db, "admin:menu", mark, now);
}

interface Sums {
  n: number;
  people: number;
  vol: number;
  fee: number;
  ref: number;
  failed: number;
}

async function sums(db: D1Database, since: number): Promise<Sums> {
  const r = await db
    .prepare(
      `SELECT COALESCE(SUM(status = 'done'), 0) AS n, COUNT(DISTINCT CASE WHEN status = 'done' THEN user_id END) AS people,
        COALESCE(SUM(CASE WHEN status = 'done' THEN CAST(core AS REAL) END), 0) / 1e18 AS vol,
        COALESCE(SUM(CASE WHEN status = 'done' AND fee_state = 'sent' THEN CAST(fee AS REAL) - CAST(ref_fee AS REAL) END), 0) / 1e18 AS fee,
        COALESCE(SUM(CASE WHEN ref_state IN ('paid', 'told') THEN CAST(ref_fee AS REAL) END), 0) / 1e18 AS ref,
        COALESCE(SUM(status = 'failed'), 0) AS failed
       FROM trades WHERE side <> 'withdraw' AND created_at >= ?`,
    )
    .bind(since)
    .first<Sums>();
  return r!;
}

async function held(d: Deps): Promise<{wallets: number; funded: number; core: number}> {
  const ws = (await d.db.prepare("SELECT address FROM trade_users UNION ALL SELECT address FROM trade_wallets").all<{address: `0x${string}`}>()).results ?? [];
  let [funded, core] = [0, 0];
  for (let i = 0; i < ws.length; i += PART) {
    for (const v of await coreIn(d.client, ws.slice(i, i + PART))) {
      if (v > 0n) funded++;
      core += ui.n18(v);
    }
  }
  return {wallets: ws.length, funded, core};
}

const whole = (n: number) => n.toLocaleString("en-US");
const trades = (n: number) => `${whole(n)} trade${n === 1 ? "" : "s"}`;

async function adminText(d: Deps): Promise<string> {
  const now = d.now ?? Date.now();
  const [day, week, all, people, h, fees, code, top, usd] = await Promise.all([
    sums(d.db, now - DAY),
    sums(d.db, now - 7 * DAY),
    sums(d.db, 0),
    d.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(created_at >= ?), 0) AS fresh FROM trade_users").bind(now - DAY).first<{n: number; fresh: number}>(),
    held(d).catch(() => null),
    d.client.getBalance({address: FEE_WALLET}).catch(() => null),
    // false: Core didn't answer, so nothing is said about it.
    d.client.getCode({address: PAIR_SWAP}).then((c) => c ?? "0x", () => false as const),
    d.db.prepare("SELECT token, MAX(symbol) AS symbol, COUNT(*) AS n, SUM(CAST(core AS REAL)) / 1e18 AS vol FROM trades WHERE status = 'done' AND side <> 'withdraw' AND created_at >= ? GROUP BY token ORDER BY vol DESC LIMIT 5").bind(now - 7 * DAY).all<{token: string; symbol: string; n: number; vol: number}>(),
    usdNow(d),
  ]);
  const worth = (v: number) => `${amount(v)} CORE${usd && v ? ` ≈ $${amount(v * usd)}` : ""}`;
  const block = (title: string, s: Sums) => [
    "",
    `<b>${title}</b>`,
    `🔄 ${trades(s.n)} by ${whole(s.people)} ${s.people === 1 ? "person" : "people"}`,
    `📊 Traded: ${worth(s.vol)}`,
    `💰 Fees earned: <b>${worth(s.fee)}</b>`,
    ...(s.ref ? [`🎁 Paid to referrers: ${worth(s.ref)}`] : []),
    ...(s.failed ? [`⚠️ Not completed: ${whole(s.failed)}`] : []),
  ];
  const tokens = top.results ?? [];
  return [
    "🛠 <b>Admin</b> · only you can open this",
    "",
    `👥 People: <b>${whole(people!.n)}</b>${people!.fresh ? ` (+${whole(people!.fresh)} in 24 hours)` : ""}`,
    ...(h ? [`👛 Wallets: <b>${whole(h.wallets)}</b>, ${whole(h.funded)} with CORE`, `🏦 CORE in all of them: ${worth(h.core)}`] : ["👛 Wallets: couldn't reach Core. Tap Refresh."]),
    ...block("Last 24 hours", day),
    ...block("Last 7 days", week),
    ...block("Since the start", all),
    ...(tokens.length ? ["", "<b>Most traded, 7 days</b>", ...tokens.map((t, i) => `${i + 1}. ${esc((t.symbol || short(t.token)).slice(0, 16))}: ${amount(t.vol)} CORE, ${trades(t.n)}`)] : []),
    "",
    "<b>Admin wallet</b> (gets the fees, opens the Admin page)",
    `<code>${FEE_WALLET}</code>`,
    ...(fees === null ? [] : [`Balance: ${worth(ui.n18(fees))}`]),
    ...(code === false ? [] : ["", `🔗 BOW, NEKO and USDT pairs: ${code === "0x" ? "<b>off</b>. Open the Admin page, find “Pair tokens in the bot” and press Deploy." : "on ✅"}`]),
  ].join("\n");
}

const SEEN = "admin:seen";
const newsOn = async (d: Deps) => (await getMeta(d.db, "admin:news"))?.value !== "off";
export const switchNews = async (d: Deps) => setMeta(d.db, "admin:news", (await newsOn(d)) ? "off" : "on");

/** Every minute: one message to the owner about what happened since the last one. Nothing happened, no message. */
export async function adminNews(d: Deps): Promise<void> {
  const owner = await savedOwner(d);
  if (!owner) return;
  const now = d.now ?? Date.now();
  // Up to the first trade that is still going, so its end isn't missed. One that hangs longer doesn't hold up the rest.
  const at = await d.db
    .prepare("SELECT COALESCE((SELECT MIN(id) - 1 FROM trades WHERE status IN ('new', 'sent') AND created_at > ?), (SELECT MAX(id) FROM trades), 0) AS t, COALESCE((SELECT MAX(rowid) FROM trade_users), 0) AS u")
    .bind(now - 600_000)
    .first<{t: number; u: number}>();
  const saved = (await getMeta(d.db, SEEN))?.value;
  const [t0, u0] = saved ? saved.split(":").map(Number) : [at!.t, at!.u];
  const [t1, u1] = [Math.max(t0, at!.t), Math.max(u0, at!.u)];
  if (!saved) return setMeta(d.db, SEEN, `${t1}:${u1}`, now);
  if (t1 === t0 && u1 === u0) return;
  // Two runs at once: only one of them tells it.
  const mine = await d.db.prepare("UPDATE meta SET value = ?, ts = ? WHERE key = ? AND value = ?").bind(`${t1}:${u1}`, now, SEEN, saved).run();
  if (!mine.meta?.changes || !(await newsOn(d))) return;
  const [rows, people] = await Promise.all([
    d.db
      .prepare(
        `SELECT side, token, MAX(symbol) AS symbol, status, COUNT(*) AS n, SUM(CAST(core AS REAL)) / 1e18 AS vol, SUM(CASE WHEN side <> 'withdraw' THEN CAST(fee AS REAL) - CAST(ref_fee AS REAL) ELSE 0 END) / 1e18 AS fee
         FROM trades WHERE id > ? AND id <= ? AND status IN ('done', 'failed') GROUP BY side, CASE WHEN status = 'done' THEN token ELSE '' END, status ORDER BY side, vol DESC`,
      )
      .bind(t0, t1)
      .all<{side: string; token: string; symbol: string; status: string; n: number; vol: number; fee: number}>(),
    d.db.prepare("SELECT COALESCE(SUM(rowid > ?), 0) AS fresh, COUNT(*) AS n FROM trade_users").bind(u0).first<{fresh: number; n: number}>(),
  ]);
  const all = rows.results ?? [];
  const done = all.filter((r) => r.status === "done");
  const swaps = done.filter((r) => r.side !== "withdraw");
  const sent = done.filter((r) => r.side === "withdraw");
  const sum = (rs: typeof all, k: "n" | "vol" | "fee") => rs.reduce((s, r) => s + r[k], 0);
  const failed = sum(all.filter((r) => r.status === "failed"), "n");
  const name = (r: (typeof all)[number]) => esc((r.symbol || short(r.token)).slice(0, 16));
  const lines = [
    ...(people!.fresh > 0 ? [`👋 ${whole(people!.fresh)} new ${people!.fresh === 1 ? "person" : "people"} (${whole(people!.n)} in all)`] : []),
    ...swaps.slice(0, 15).map((r) => `${r.side === "buy" ? "🟢 Bought" : "🔴 Sold"} <b>${name(r)}</b>: ${amount(r.vol)} CORE, ${trades(r.n)}`),
    ...(swaps.length > 15 ? [`… and ${swaps.length - 15} more tokens`] : []),
    ...(sent.length ? [`📤 Sent out of wallets: ${whole(sum(sent, "n"))}${sum(sent, "vol") ? `, ${amount(sum(sent, "vol"))} CORE` : ""}`] : []),
    ...(failed ? [`⚠️ Not completed: ${whole(failed)}`] : []),
    ...(sum(swaps, "fee") > 0 ? [`💰 Fees: <b>${amount(sum(swaps, "fee"))} CORE</b>`] : []),
  ];
  if (lines.length) await d.tg.send(String(owner), `🛠 <b>Bot activity</b>\n${lines.join("\n")}`, {reply_markup: {inline_keyboard: [[{text: "🛠 Admin", callback_data: "t:adm"}]]}});
}

const buttons = (on: boolean): ui.Markup => ({
  inline_keyboard: [
    [{text: on ? "🔔 Activity messages: on" : "🔕 Activity messages: off", callback_data: "t:adn"}],
    [{text: "🔄 Refresh", callback_data: "t:adm"}, {text: "🌐 Admin page", url: "https://roadsterx.site/tools/#/admin"}],
    [ui.BACK, ui.MENU_BTN],
  ],
});

/** The page. The caller has checked who asks. */
export async function adminView(d: Deps, me: string, on?: any): Promise<void> {
  await show(d, me, on, await adminText(d), buttons(await newsOn(d)));
}
