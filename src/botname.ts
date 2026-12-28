import {getMeta, setMeta} from "./db";
import type {Telegram} from "./telegram";

/** The bot's own @name, asked once. */
export async function botUsername(d: {db: D1Database; tg: Telegram}): Promise<string> {
  const row = await getMeta(d.db, "bot_username");
  if (row?.value) return row.value;
  const r = await d.tg.call<{username: string}>("getMe", {});
  const u = r.ok && r.result?.username ? r.result.username : "";
  if (u) await setMeta(d.db, "bot_username", u);
  return u;
}
