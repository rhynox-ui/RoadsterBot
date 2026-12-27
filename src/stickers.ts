// The Roadster sticker packs: /stickers shows them, and the bot makes them in Telegram once.
// Each pack is one ready upload on the website (a multipart form with the title, emoji and 50 pictures).
import {getMeta, setMeta} from "./db";
import {GAME} from "./leaderboard";
import type {Telegram} from "./telegram";

export const BOUNDARY = "RoadsterStickerPack";
export const PACKS = [
  {name: "roadsterlive_by_RoadcoreBot", button: "🎬 Live stickers", file: "/stickers/live.form"},
  {name: "roadster_by_RoadcoreBot", button: "🖼 Normal stickers", file: "/stickers/normal.form"},
] as const;
const RETRY_MS = 10 * 60_000;
const key = (name: string) => `stickers:${name}`;

/** Makes the packs that don't exist yet, owned by the creator of the project's group. One pack per run. */
export async function stickerCron(d: {db: D1Database; tg: Telegram}, now = Date.now()): Promise<void> {
  for (const pack of PACKS) {
    const saved = await getMeta(d.db, key(pack.name));
    if (saved && (saved.value === "ok" || now - saved.ts < RETRY_MS)) continue;
    const home = (await getMeta(d.db, "news:home"))?.value;
    if (!home) return;
    const note = (v: string) => setMeta(d.db, key(pack.name), v.slice(0, 300), now);
    await note("making");
    if ((await d.tg.call("getStickerSet", {name: pack.name})).ok) return note("ok");
    const admins = await d.tg.call<{status: string; user: {id: number}}[]>("getChatAdministrators", {chat_id: home});
    const owner = admins.result?.find((a) => a.status === "creator")?.user.id;
    if (!owner) return note(`no owner: ${admins.description ?? "not found"}`);
    const file = await fetch(`${GAME}${pack.file}`).catch(() => null);
    if (!file?.ok) return note(`file ${file?.status ?? "offline"}`);
    const r = await d.tg.upload("createNewStickerSet", {user_id: owner}, await file.arrayBuffer(), BOUNDARY);
    return note(r.ok ? "ok" : `error: ${r.description ?? r.error_code}`);
  }
}

export async function stickersView(db: D1Database): Promise<{text: string; markup: {inline_keyboard: {text: string; url: string}[][]}}> {
  const ready: (typeof PACKS)[number][] = [];
  for (const p of PACKS) if ((await getMeta(db, key(p.name)))?.value === "ok") ready.push(p);
  return {
    text: ready.length ? "🏎 <b>Roadster stickers</b>\nTap a pack, then Add." : "The Roadster stickers are being made. Try again in a few minutes.",
    markup: {inline_keyboard: ready.map((p) => [{text: p.button, url: `https://t.me/addstickers/${p.name}`}])},
  };
}
