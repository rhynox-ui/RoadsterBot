// The keys of many wallets in one file, for their owner only: in a ZIP with a strong password, or as a plain CSV.
// Nothing of it is saved or logged here, and both messages delete themselves.
import {show, type Deps} from "./screen";
import {count, ranges} from "./fleet";
import {lockedZip, newPassword} from "./lockedzip";
import {getUser, TradeError, walletKey, walletsOf, type TradeUser} from "./store";
import {visit} from "./nav";
import * as ui from "./ui";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** How long the file and its password stay in the chat. */
const STAY_MS = 5 * 60_000;
/** s = the ticked wallets, a = all. */
type Which = "s" | "a";

async function chosen(d: Deps, u: TradeUser, which: Which): Promise<number[]> {
  const all = (await walletsOf(d.db, u.user_id)).map((w) => w.n);
  if (which === "a") return all;
  const sel = new Set(((await d.db.prepare("SELECT n FROM fleet_sel WHERE user_id = ?").bind(u.user_id).all<{n: number}>()).results ?? []).map((r) => r.n));
  return all.filter((n) => sel.has(n));
}

/** Buttons "t:kx:…" (ask), "t:kz:…" (locked) and "t:kc:…" (plain). */
export async function onExportTap(d: Deps, u: TradeUser, data: string, on: any, answer: (text?: string) => Promise<unknown>): Promise<unknown> {
  const m = /^t:k([xzc]):([sa])$/.exec(data);
  if (!m) return answer();
  const which = m[2] as Which;
  const ns = await chosen(d, u, which);
  if (!ns.length) return answer("Tick the wallets first, or tap ✅ Select all.");
  await answer();
  if (m[1] === "x") {
    await visit(d.db, u.user_id, data);
    return show(d, u.user_id, on, askText(ns), askButtons(which));
  }
  await d.tg.call("editMessageText", {chat_id: u.user_id, message_id: on.message_id, text: `⏳ Preparing the keys of ${count(ns.length)}…`});
  return sendFile(d, u, ns, m[1] === "z");
}

const askText = (ns: number[]) =>
  [
    `🔑 <b>Export the keys of ${count(ns.length)}</b> (${ranges(ns)})`,
    "You get one file with the number, address and private key of each wallet.",
    "",
    "🔒 <b>Locked file</b> (best): nobody can open it without the password I send you. You need an app like <b>ZArchiver</b> or <b>RAR</b> on a phone, or <b>7-Zip</b> on a computer.",
    "📄 <b>Plain CSV</b>: opens anywhere, also for anyone who gets the file.",
    "",
    `⚠️ Anyone with these keys can take everything in ${ns.length === 1 ? "this wallet" : "these wallets"}. Never send the file to anyone, also not to us.`,
  ].join("\n");
const askButtons = (which: Which): ui.Markup => ({
  inline_keyboard: [[{text: "🔒 Locked file (best)", callback_data: `t:kz:${which}`}], [{text: "📄 Plain CSV", callback_data: `t:kc:${which}`}], [ui.BACK, {text: "Cancel", callback_data: which === "s" ? "t:f" : "t:wal"}]],
});

async function sendFile(d: Deps, u: TradeUser, ns: number[], locked: boolean) {
  const me = u.user_id;
  const rows = ["Wallet,Address,Private key"];
  for (const n of ns) {
    const w = await getUser(d.db, me, n);
    if (!w) throw new TradeError("I can't find one of these wallets. Open 👛 Wallet and try again.");
    rows.push(`${n},${w.address},${walletKey(d.env, w)}`);
  }
  const csv = `${rows.join("\r\n")}\r\n`;
  const now = new Date(d.now ?? Date.now());
  const name = `roadster-wallets-${now.toISOString().slice(0, 10)}`;
  const gone = async (id?: number) => id && d.db.prepare("INSERT OR REPLACE INTO cleanup (chat_id, message_id, at) VALUES (?, ?, ?)").bind(me, id, now.getTime() + STAY_MS).run();
  const failed = () => d.tg.send(me, "❌ I couldn't send the file. Nothing was shared. Please try again.", {reply_markup: {inline_keyboard: [[ui.STEP_BACK, ui.MENU_BTN]]}});

  const password = locked ? newPassword() : "";
  if (locked) {
    // First the password: a file without it would be useless.
    const p = await d.tg.call<{message_id: number}>("sendMessage", {chat_id: me, text: `🔐 <b>The password of your file</b>\n<tg-spoiler><code>${password}</code></tg-spoiler>\n\nTap it to copy, then save it somewhere else than the file. I don't keep it, so I can't give it to you again.\n\nThis message deletes itself in 5 minutes.`, parse_mode: "HTML"});
    if (!p.ok) return failed();
    await gone(p.result?.message_id);
  }
  const f = new FormData();
  f.set("chat_id", me);
  f.set("document", locked ? new Blob([(await lockedZip(`${name}.csv`, csv, password, now)) as unknown as ArrayBuffer], {type: "application/zip"}) : new Blob([csv], {type: "text/csv"}), `${name}.${locked ? "zip" : "csv"}`);
  f.set("caption", `${locked ? "🔒" : "⚠️"} Keys of ${count(ns.length)} (${ranges(ns)}).${locked ? "" : " This file is NOT locked."}\nDownload it now and keep it safe: this message deletes itself in 5 minutes. Then check that you can open it.`);
  f.set("reply_markup", JSON.stringify({inline_keyboard: [[{text: "🚗 My fleet", callback_data: "t:f"}, ui.MENU_BTN]]}));
  const r = await d.tg.call<{message_id: number}>("sendDocument", f);
  if (!r.ok) return failed();
  await gone(r.result?.message_id);
}
