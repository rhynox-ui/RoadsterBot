// /admin: the bot's numbers, for the owner only. It shows totals, never whose wallet or trade it is, and it can't change or send anything.
// The owner is whoever created the project's group: asked from Telegram every time, so there is no id or password to keep here.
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

export async function isOwner(d: Deps, id: number): Promise<boolean> {
  const home = await homeOf(d);
  if (!home) return false;
  const r = await d.tg.call<{status: string}>("getChatMember", {chat_id: home, user_id: id});
  return r.ok && r.result?.status === "creator";
}

/** The owner's own menu also lists /admin. Looked at once a day, or when the menu changes. */
export async function ownerMenu(d: Deps, commands: {command: string; description: string}[]): Promise<void> {
  const now = d.now ?? Date.now();
  const mark = commands.map((c) => `${c.command}: ${c.description}`).join("\n");
  const saved = await getMeta(d.db, "admin:menu");
  if (saved && now - saved.ts < DAY && saved.value === mark) return;
  const home = await homeOf(d);
  if (!home) return;
  const all = await d.tg.call<{status: string; user: {id: number}}[]>("getChatAdministrators", {chat_id: home});
  const owner = all.result?.find((a) => a.status === "creator")?.user.id;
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

const BUTTONS: ui.Markup = {
  inline_keyboard: [
    [{text: "🔄 Refresh", callback_data: "t:adm"}, {text: "🌐 Admin page", url: "https://roadsterx.site/tools/#/admin"}],
    [ui.BACK, ui.MENU_BTN],
  ],
};

/** The page. The caller has checked who asks. */
export async function adminView(d: Deps, me: string, on?: any): Promise<void> {
  await show(d, me, on, await adminText(d), BUTTONS);
}
