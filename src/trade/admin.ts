// /admin: the bot's numbers, for the owner only. It shows totals, never whose wallet or trade it is, and the pages behind its buttons (panel.ts) can't touch a user's coins.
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
    "<b>Admin wallet</b> (gets the fees)",
    `<code>${FEE_WALLET}</code>`,
    ...(fees === null ? [] : [`Balance: ${worth(ui.n18(fees))}`]),
    ...(code === false ? [] : ["", `🔗 BOW, NEKO and USDT pairs: ${code === "0x" ? "<b>off</b>. Tap 🔗 Pairs below to switch them on." : "on ✅"}`]),
  ].join("\n");
}

const LAST = 20;
const ago = (ms: number) => {
  const m = Math.floor(ms / 60_000);
  return m < 1 ? "now" : m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)} h` : `${Math.floor(m / 1440)} d`;
};

/** What happened last, newest first. Read only when the owner opens it: the bot never sends activity by itself. */
async function activityText(d: Deps): Promise<string> {
  const now = d.now ?? Date.now();
  const [rows, people] = await Promise.all([
    // The same thing done by several wallets within a minute is one line.
    d.db
      .prepare(
        `SELECT side, MAX(token) AS token, MAX(symbol) AS symbol, status, COUNT(*) AS n, SUM(CAST(core AS REAL)) / 1e18 AS vol, MAX(created_at) AS at
         FROM trades WHERE status IN ('done', 'failed') GROUP BY created_at / 60000, side, token, status ORDER BY at DESC LIMIT ?`,
      )
      .bind(LAST)
      .all<{side: string; token: string; symbol: string; status: string; n: number; vol: number; at: number}>(),
    d.db.prepare("SELECT created_at AS at FROM trade_users ORDER BY created_at DESC LIMIT ?").bind(LAST).all<{at: number}>(),
  ]);
  const line = (r: NonNullable<typeof rows.results>[number]) => {
    const name = esc((r.symbol || (r.token ? short(r.token) : "")).slice(0, 16));
    const many = r.n > 1 ? `, ${trades(r.n)}` : "";
    if (r.status === "failed") return `⚠️ Not completed: ${r.side}${name ? ` ${name}` : ""}${r.n > 1 ? `, ${whole(r.n)} times` : ""}`;
    if (r.side === "withdraw") return `📤 Sent out${r.vol ? ` ${amount(r.vol)} CORE` : name ? ` ${name}` : ""}${r.n > 1 ? `, ${whole(r.n)} times` : ""}`;
    return `${r.side === "buy" ? "🟢 Bought" : "🔴 Sold"} <b>${name}</b>: ${amount(r.vol)} CORE${many}`;
  };
  const all = [...(rows.results ?? []).map((r) => ({at: r.at, text: line(r)})), ...(people.results ?? []).map((p) => ({at: p.at, text: "👋 New person"}))].sort((a, b) => b.at - a.at).slice(0, LAST);
  return ["📋 <b>Latest activity</b>", "Newest first. You only see this when you open it.", "", ...(all.length ? all.map((a) => `${a.text} · ${ago(now - a.at)}`) : ["Nothing yet."])].join("\n");
}

export const activityView = async (d: Deps, me: string, on?: any) =>
  show(d, me, on, await activityText(d), {inline_keyboard: [[{text: "🔄 Refresh", callback_data: "t:ada"}], [ui.BACK, ui.MENU_BTN]]});

const BUTTONS: ui.Markup = {
  inline_keyboard: [
    [{text: "📋 Latest activity", callback_data: "t:ada"}],
    [{text: "🔗 Pairs", callback_data: "t:adp"}, {text: "🔄 Refresh", callback_data: "t:adm"}],
    [ui.BACK, ui.MENU_BTN],
  ],
};

/** The page. The caller has checked who asks. */
export async function adminView(d: Deps, me: string, on?: any): Promise<void> {
  await show(d, me, on, await adminText(d), BUTTONS);
}
