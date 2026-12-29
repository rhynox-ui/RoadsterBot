// Refer & earn: whoever brought a trader gets a part of the bot fee of each trade. It goes straight from that trade to
// their wallet, so nothing is kept for them and there is nothing to claim.
import {botUsername} from "../botname";
import {getMeta, setMeta} from "../db";
import type {Telegram} from "../telegram";
import {payRef, type TradeDeps} from "./engine";
import type {Trade} from "./store";
import * as ui from "./ui";

type Deps = TradeDeps & {tg: Telegram};
/** One message about earnings per person per hour at most. */
const TELL_EVERY = 3600_000;

const newCode = () => [...crypto.getRandomValues(new Uint8Array(5))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** The person's own code. Random, so a link doesn't show anybody's Telegram id. */
async function codeOf(db: D1Database, id: string): Promise<string> {
  await db.prepare("INSERT OR IGNORE INTO trade_refs (user_id, code) VALUES (?, ?)").bind(id, newCode()).run();
  return (await db.prepare("SELECT code FROM trade_refs WHERE user_id = ?").bind(id).first<{code: string}>())!.code;
}

/**
 * Somebody opened a referral link. Counts once, only before their first trade, never for their own link, and never for
 * two people who bring each other.
 */
export async function join(d: Deps, id: string, code: string): Promise<boolean> {
  const by = (await d.db.prepare("SELECT user_id FROM trade_refs WHERE code = ?").bind(code).first<{user_id: string}>())?.user_id;
  if (!by || by === id) return false;
  await codeOf(d.db, id);
  const r = await d.db
    .prepare(
      `UPDATE trade_refs SET ref_by = ?1, joined_at = ?2 WHERE user_id = ?3 AND ref_by = ''
       AND NOT EXISTS (SELECT 1 FROM trades WHERE user_id = ?3 AND side <> 'withdraw' AND status IN ('sent', 'done'))
       AND NOT EXISTS (SELECT 1 FROM trade_refs WHERE user_id = ?1 AND ref_by = ?3)`,
    )
    .bind(by, d.now ?? Date.now(), id)
    .run();
  return (r.meta?.changes ?? 0) > 0;
}

export async function referView(d: Deps, id: string): Promise<{text: string; markup: ui.Markup}> {
  const [code, bot] = [await codeOf(d.db, id), await botUsername(d)];
  const [people, money, w] = await Promise.all([
    d.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(EXISTS (SELECT 1 FROM trades t WHERE t.user_id = r.user_id AND t.ref_by = ?1 AND t.status = 'done')), 0) AS active FROM trade_refs r WHERE ref_by = ?1").bind(id).first<{n: number; active: number}>(),
    d.db.prepare("SELECT COALESCE(SUM(CASE WHEN ref_state IN ('paid', 'told') THEN CAST(ref_fee AS REAL) END), 0) AS paid FROM trades WHERE ref_by = ?").bind(id).first<{paid: number}>(),
    d.db.prepare("SELECT address FROM trade_users WHERE user_id = ?").bind(id).first<{address: string}>(),
  ]);
  const link = `https://t.me/${bot}?start=r_${code}`;
  return {text: ui.referText({link, joined: people?.n ?? 0, active: people?.active ?? 0, earned: (money?.paid ?? 0) / 1e18, address: w?.address ?? ""}), markup: ui.referButtons(link)};
}

/** Every minute: sends shares that couldn't go out right after their trade, and tells people what they earned. */
export async function referCron(d: Deps, lock: (user: string, run: () => Promise<void>) => Promise<unknown>): Promise<void> {
  const now = d.now ?? Date.now();
  // For a day. After that the trader's wallet is empty for good, or it would have worked.
  const open = (await d.db.prepare("SELECT * FROM trades WHERE ref_state IN ('due', 'sent') AND status = 'done' AND w > 0 AND created_at > ? ORDER BY RANDOM() LIMIT 10").bind(now - 86_400_000).all<Trade>()).results ?? [];
  for (const t of open) await lock(t.user_id, async () => void (await payRef(d, t.id))).catch((e) => console.log("referral", t.id, String((e as Error)?.message ?? e).slice(0, 200)));
  const news = (await d.db.prepare("SELECT ref_by, COUNT(*) AS n, SUM(CAST(ref_fee AS REAL)) AS sum, MAX(id) AS last FROM trades WHERE ref_state = 'paid' GROUP BY ref_by LIMIT 10").all<{ref_by: string; n: number; sum: number; last: number}>()).results ?? [];
  for (const r of news) {
    const key = `reftold:${r.ref_by}`;
    if (now - Number((await getMeta(d.db, key))?.value ?? 0) < TELL_EVERY) continue;
    await setMeta(d.db, key, String(now));
    await d.db.prepare("UPDATE trades SET ref_state = 'told' WHERE ref_state = 'paid' AND ref_by = ? AND id <= ?").bind(r.ref_by, r.last).run();
    await d.tg.send(r.ref_by, ui.earnedText(r.sum / 1e18, r.n), {disable_notification: true, reply_markup: {inline_keyboard: [[{text: "🎁 Refer & earn", callback_data: "t:ref"}, ui.MENU_BTN]]}});
  }
}
