// The portal: a public channel with a "Tap to verify" button for a private group.
// People tap an emoji in a private chat with the bot and get a link that works once, for ten minutes.
// It never asks for a phone number, a login code, a QR scan or a wallet (that's what fake verify bots do).
import {getMeta, setMeta} from "./db";
import {esc} from "./format";
import {CAPTCHA_NAMES, makeCaptcha} from "./guard";
import type {Telegram} from "./telegram";

export interface PortalDeps {
  db: D1Database;
  tg: Telegram;
  now?: number;
}

const LINK_MS = 10 * 60_000;
const CAPTCHA_MS = 5 * 60_000;
/** After a wrong tap. */
const RETRY_MS = 60_000;
const nowOf = (d: PortalDeps) => d.now ?? Date.now();

export const SAFETY = "🔒 This check only asks you to tap an emoji. We never ask for your phone number, a login code, a QR scan, your wallet or your seed phrase.";

export const parseVerifyStart = (arg: string | undefined) => /^v(-\d{1,20})$/.exec(arg ?? "")?.[1] ?? null;

async function portalOf(d: PortalDeps, group: string): Promise<{channel: string; title: string} | null> {
  const row = await getMeta(d.db, `portal:${group}`);
  return row?.value ? (JSON.parse(row.value) as {channel: string; title: string}) : null;
}

/** "@name", "t.me/name" or "-100…" → what Telegram accepts as a chat. */
export function channelArg(s: string | undefined): string | null {
  const v = (s ?? "").trim().replace(/^(?:https?:\/\/)?t\.me\//i, "@");
  return /^@[A-Za-z][A-Za-z0-9_]{3,31}$/.test(v) || /^-100\d{5,17}$/.test(v) ? v : null;
}

/** A link into the group. Null when the bot may not make one. */
async function makeLink(d: PortalDeps, group: string, name: string): Promise<string | null> {
  const r = await d.tg.call<{invite_link: string}>("createChatInviteLink", {chat_id: group, name: name.slice(0, 32), member_limit: 1, expire_date: Math.floor((nowOf(d) + LINK_MS) / 1000)});
  return r.ok ? (r.result?.invite_link ?? null) : null;
}

/** /portal @channel in the group. `isAdmin` checks the person who asks, also in the channel. Returns the answer. */
export async function setPortal(d: PortalDeps, chat: {id: number; title?: string; username?: string}, userId: number | undefined, arg: string | undefined, bot: string, isAdmin: (chatId: string) => Promise<boolean>): Promise<string> {
  const group = String(chat.id);
  const have = await portalOf(d, group);
  if (/^off$/i.test(arg ?? "")) {
    await d.db.prepare("DELETE FROM meta WHERE key = ?").bind(`portal:${group}`).run();
    return have ? "Portal off. The button in the channel no longer gives links; you can delete that post." : "There is no portal here.";
  }
  const target = channelArg(arg);
  if (!target) {
    return [
      have ? `🚪 Portal is on (channel: ${esc(have.title)}). <code>/portal off</code> stops it.\n` : "🚪 <b>Portal</b>: a public channel where people verify before they get into your private group.\n",
      "1. Make a public channel and add me as admin",
      "2. Make me admin here with <b>Invite users via link</b>",
      "3. Send <code>/portal @yourchannel</code> here",
    ].join("\n");
  }
  const c = await d.tg.call<{id: number; type: string; title?: string}>("getChat", {chat_id: target});
  if (!c.ok || c.result?.type !== "channel") return "I can't find that channel. Add me to it as admin first, then try again.";
  const channel = String(c.result.id);
  // Without this, anyone could make the bot post in a channel that isn't theirs.
  if (!userId || !(await isAdmin(channel))) return "You must be an admin of that channel too. If you post here anonymously, turn that off for a moment and send it again.";
  if (!(await makeLink(d, group, "portal test"))) return "I can't make invite links here. Make me admin with <b>Invite users via link</b>, then try again.";
  const title = chat.title ?? "our group";
  const sent = await d.tg.send(channel, `🛡 <b>${esc(title)}</b>\n\nThis group is protected by Roadster Bot.\nTap the button to verify and get your link.\n\n${SAFETY}`, {
    reply_markup: {inline_keyboard: [[{text: "✅ Tap to verify", url: `https://t.me/${bot}?start=v${group}`}]]},
  });
  if (!sent.ok) return "I can't post in that channel. Make me admin there with <b>Post messages</b>, then try again.";
  await setMeta(d.db, `portal:${group}`, JSON.stringify({channel, title: c.result.title ?? target}), nowOf(d));
  return `✅ Portal is on in <b>${esc(c.result.title ?? target)}</b>. Pin that post, and share the channel instead of the group link.${chat.username ? "\n\n⚠️ This group is public, so people can still join without the portal. Make it private, or use <code>/verify on</code> to check people here." : ""}`;
}

async function ask(d: PortalDeps, userId: number, group: string, title: string, rnd?: () => number) {
  const c = makeCaptcha(rnd);
  const target = c.choices[c.answer];
  await d.db
    .prepare("INSERT OR REPLACE INTO captchas (chat_id, user_id, answer, message_id, expires_at) VALUES (?, ?, ?, NULL, ?)")
    .bind(`p:${group}`, String(userId), c.answer, nowOf(d) + CAPTCHA_MS)
    .run();
  await d.tg.send(String(userId), `🛡 <b>${esc(title)}</b>\n\nTap the <b>${target} ${CAPTCHA_NAMES[target]}</b> to get your link.\n\n${SAFETY}`, {
    reply_markup: {inline_keyboard: [0, 1].map((row) => c.choices.slice(row * 3, row * 3 + 3).map((e, i) => ({text: e, callback_data: `pv:${group}:${row * 3 + i}`})))},
  });
}

const groupTitle = async (d: PortalDeps, group: string) => (await d.db.prepare("SELECT title FROM chats WHERE chat_id = ?").bind(group).first<{title: string}>())?.title || "the group";

/** "Tap to verify" opened the bot in private. */
export async function startVerify(d: PortalDeps, userId: number, group: string, rnd?: () => number): Promise<void> {
  const say = (t: string) => d.tg.send(String(userId), t);
  // Only groups whose admins opened a portal: links to other groups are never given out.
  if (!(await portalOf(d, group))) return void (await say("This verify button is no longer active."));
  const m = await d.tg.call<{status: string; is_member?: boolean}>("getChatMember", {chat_id: group, user_id: userId});
  const st = m.ok ? m.result?.status : undefined;
  if (st === "kicked") return void (await say("You can't join this group. Its admins removed you."));
  if (st === "creator" || st === "administrator" || st === "member" || (st === "restricted" && m.result?.is_member)) return void (await say("You're already in the group ✅"));
  const wait = await getMeta(d.db, `pwait:${group}:${userId}`);
  if (wait && nowOf(d) - wait.ts < RETRY_MS) return void (await say("Wrong emoji last time. Wait a minute, then tap verify again."));
  await ask(d, userId, group, await groupTitle(d, group), rnd);
}

/** An emoji tapped in the private check. */
export async function onPortalTap(d: PortalDeps, q: {id: string; from: {id: number}; message?: {message_id: number}}, group: string, choice: number): Promise<void> {
  const user = String(q.from.id);
  const answer = (text?: string) => d.tg.call("answerCallbackQuery", {callback_query_id: q.id, ...(text ? {text} : {})});
  const edit = (text: string, markup?: unknown) => d.tg.call("editMessageText", {chat_id: user, message_id: q.message?.message_id, text, parse_mode: "HTML", ...(markup ? {reply_markup: markup} : {})});
  const row = await d.db.prepare("SELECT answer, expires_at FROM captchas WHERE chat_id = ? AND user_id = ?").bind(`p:${group}`, user).first<{answer: number; expires_at: number}>();
  if (!row || row.expires_at <= nowOf(d) || !(await portalOf(d, group))) return void (await answer("This check has ended. Tap verify in the channel again."));
  const gone = await d.db.prepare("DELETE FROM captchas WHERE chat_id = ? AND user_id = ?").bind(`p:${group}`, user).run();
  if ((gone.meta?.changes ?? 0) === 0) return void (await answer()); // two quick taps: only the first counts
  if (row.answer !== choice) {
    await setMeta(d.db, `pwait:${group}:${user}`, "1", nowOf(d));
    await answer("Wrong emoji");
    await edit("❌ That was the wrong emoji. Wait a minute, then tap verify in the channel again.");
    return;
  }
  const link = await makeLink(d, group, `portal ${user}`);
  await answer(link ? "✅ Verified" : undefined);
  if (!link) return void (await edit("You passed, but I can't make a link right now. Please tell the group's admins."));
  await setMeta(d.db, `pok:${group}:${user}`, "1", nowOf(d));
  await edit("✅ <b>Verified!</b>\nYour link works once, for 10 minutes. Don't share it.", {inline_keyboard: [[{text: "➡️ Join the group", url: link}]]});
}

/** Did this person pass the portal in the last hour? Then the group's own join check isn't needed again. */
export async function passedPortal(db: D1Database, group: string, userId: number, now: number): Promise<boolean> {
  const row = await getMeta(db, `pok:${group}:${userId}`);
  return !!row && now - row.ts < 60 * 60_000;
}
