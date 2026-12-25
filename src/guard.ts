// Group tools, so the group needs no other bot: verify on join, welcome, anti-spam, moderation,
// warnings, notes, rules, auto-replies, scheduled posts and an admin log.
import {getMeta, setMeta} from "./db";
import {esc, readLinks, type Link} from "./format";
import {OPEN_PERMS, LOCKED_PERMS} from "./raid";
import {parseLinks} from "./settings";
import type {Telegram} from "./telegram";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Msg = any;

export interface GuardDeps {
  db: D1Database;
  tg: Telegram;
  now?: number;
}

/* ---------- settings ---------- */

export interface GroupSettings {
  verify: boolean;
  verifyMinutes: number;
  antibot: boolean;
  welcome: boolean;
  welcomeText: string;
  welcomeLinks: string;
  welcomeDeleteSec: number;
  rules: string;
  antilink: boolean;
  allowDomains: string[];
  antiforward: boolean;
  antiscam: boolean;
  blocklist: string[];
  flood: number;
  cleanService: boolean;
  warnLimit: number;
  warnAction: "mute" | "kick" | "ban";
  logChat: string | null;
}

export const DEFAULT_WELCOME = "👋 Welcome {mention} to <b>{group}</b>!";
export const DEFAULT_ALLOW = ["x.com", "twitter.com", "roadsterx.site", "memeko.fun", "scan.coredao.org", "geckoterminal.com", "t.me"];

export const DEFAULT_SETTINGS: GroupSettings = {
  verify: false,
  verifyMinutes: 5,
  antibot: true,
  welcome: false,
  welcomeText: DEFAULT_WELCOME,
  welcomeLinks: "[]",
  welcomeDeleteSec: 0,
  rules: "",
  antilink: false,
  allowDomains: DEFAULT_ALLOW,
  antiforward: false,
  antiscam: false,
  blocklist: [],
  flood: 0,
  cleanService: false,
  warnLimit: 3,
  warnAction: "mute",
  logChat: null,
};

/** Common scam lines in crypto groups. */
export const SCAM_PHRASES = [
  "dm me",
  "dm for",
  "inbox me",
  "message me privately",
  "airdrop claim",
  "claim your airdrop",
  "wallet validation",
  "validate your wallet",
  "sync your wallet",
  "rectify your wallet",
  "connect your wallet to claim",
  "recover your funds",
  "recover lost funds",
  "send me your seed",
  "seed phrase",
  "private key",
  "support team will contact",
  "contact support at",
  "guaranteed profit",
  "double your",
  "investment opportunity",
];

const cache = new Map<string, {s: GroupSettings; at: number}>();

export async function getSettings(db: D1Database, chatId: string, now = Date.now()): Promise<GroupSettings> {
  const c = cache.get(chatId);
  if (c && now - c.at < 30_000) return c.s;
  const row = await db.prepare("SELECT settings FROM groups WHERE chat_id = ?").bind(chatId).first<{settings: string}>();
  let s: GroupSettings = DEFAULT_SETTINGS;
  try {
    if (row) s = {...DEFAULT_SETTINGS, ...(JSON.parse(row.settings) as Partial<GroupSettings>)};
  } catch {
    /* defaults */
  }
  cache.set(chatId, {s, at: now});
  return s;
}

export async function saveSettings(db: D1Database, chatId: string, patch: Partial<GroupSettings>, now = Date.now()): Promise<GroupSettings> {
  cache.delete(chatId);
  const s = {...(await getSettings(db, chatId, now)), ...patch};
  await db
    .prepare("INSERT INTO groups (chat_id, settings, updated_at) VALUES (?, ?, ?) ON CONFLICT(chat_id) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at")
    .bind(chatId, JSON.stringify(s), now)
    .run();
  cache.set(chatId, {s, at: now});
  return s;
}

export const clearSettingsCache = () => cache.clear();

/* ---------- admins (cached, so spam checks don't call Telegram for every message) ---------- */

const ANON_ADMIN = 1087968824; // @GroupAnonymousBot
const adminCache = new Map<string, {ids: Set<number>; at: number}>();

export async function adminIds(d: GuardDeps, chatId: string, fresh = false): Promise<Set<number>> {
  const now = d.now ?? Date.now();
  const c = adminCache.get(chatId);
  if (!fresh && c && now - c.at < 5 * 60_000) return c.ids;
  const r = await d.tg.call<{user: {id: number}}[]>("getChatAdministrators", {chat_id: chatId});
  const ids = new Set<number>(r.ok && Array.isArray(r.result) ? r.result.map((a) => a.user.id) : []);
  adminCache.set(chatId, {ids, at: now});
  return ids;
}

export const clearAdminCache = () => adminCache.clear();

/** Is the sender of this message an admin (incl. anonymous admins and the channel itself)? */
export async function senderIsAdmin(d: GuardDeps, m: Msg): Promise<boolean> {
  const chatId = String(m.chat.id);
  if (m.chat.type === "channel") return true;
  if (m.sender_chat?.id === m.chat.id || m.from?.id === ANON_ADMIN) return true;
  if (m.is_automatic_forward) return true; // posts from the linked channel
  if (!m.from?.id) return false;
  if ((await adminIds(d, chatId)).has(m.from.id)) return true;
  // Someone may have just been made admin: look again if the list is older than a minute.
  const c = adminCache.get(chatId);
  if (c && (d.now ?? Date.now()) - c.at > 60_000) return (await adminIds(d, chatId, true)).has(m.from.id);
  return false;
}

/* ---------- helpers ---------- */

export const mention = (u: {id: number; first_name?: string; username?: string}) =>
  `<a href="tg://user?id=${u.id}">${esc((u.first_name || u.username || String(u.id)).slice(0, 40))}</a>`;

/** "10m", "2h", "1d" → seconds. Null if not a duration. */
export function parseDuration(s: string | undefined): number | null {
  const m = /^(\d{1,4})(s|m|min|h|d|w)$/i.exec(s ?? "");
  if (!m) return null;
  const mult: Record<string, number> = {s: 1, m: 60, min: 60, h: 3600, d: 86400, w: 604800};
  const v = Number(m[1]) * mult[m[2].toLowerCase()];
  return v >= 30 && v <= 366 * 86400 ? v : null;
}

export function durationText(sec: number): string {
  if (sec % 86400 === 0) return `${sec / 86400}d`;
  if (sec % 3600 === 0) return `${sec / 3600}h`;
  return `${Math.round(sec / 60)}m`;
}

/** Domains in a message (from links and text), lower-case, without "www.". */
export function domainsIn(m: Msg): string[] {
  const out = new Set<string>();
  const text: string = m.text ?? m.caption ?? "";
  for (const e of [...(m.entities ?? []), ...(m.caption_entities ?? [])]) {
    let url = "";
    if (e.type === "text_link") url = e.url;
    else if (e.type === "url") url = text.slice(e.offset, e.offset + e.length);
    if (!url) continue;
    try {
      out.add(new URL(/^[a-z]+:\/\//i.test(url) ? url : `https://${url}`).hostname.toLowerCase().replace(/^www\./, ""));
    } catch {
      /* skip */
    }
  }
  // Links Telegram didn't mark (e.g. "site . com" is ignored; "site.com/x" is caught).
  for (const m2 of text.matchAll(/\b((?:[a-z0-9-]+\.)+(?:com|io|xyz|org|net|site|app|finance|fi|gg|me|co|ai|link|to|ly|cc|ru|top|info|live|club|pro|vip|fun))\b/gi)) {
    out.add(m2[1].toLowerCase().replace(/^www\./, ""));
  }
  return [...out];
}

export const domainAllowed = (domain: string, allow: string[]) => allow.some((a) => domain === a || domain.endsWith(`.${a}`));

/** The first blocked word or scam phrase in the text, if any. */
export function blockedPhrase(text: string, s: GroupSettings): string | null {
  const t = ` ${text.toLowerCase().replace(/\s+/g, " ")} `;
  const list = [...s.blocklist, ...(s.antiscam ? SCAM_PHRASES : [])];
  for (const w of list) {
    const re = new RegExp(`(^|[^a-z0-9])${w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`);
    if (re.test(t)) return w;
  }
  return null;
}

export function fillTemplate(text: string, u: {id: number; first_name?: string; username?: string}, group: string): string {
  return text
    .replace(/\{mention\}/g, mention(u))
    .replace(/\{name\}/g, esc(u.first_name || u.username || ""))
    .replace(/\{username\}/g, u.username ? `@${esc(u.username)}` : esc(u.first_name || ""))
    .replace(/\{group\}/g, esc(group))
    .replace(/\{id\}/g, String(u.id));
}

/** Text people type for welcome/notes/rules/filters is shown as plain text (safe), keeping {placeholders}. */
export const plain = (s: string) => esc(s).slice(0, 3500);

async function log(d: GuardDeps, chatId: string, s: GroupSettings, text: string) {
  if (!s.logChat) return;
  await d.tg.call("sendMessage", {chat_id: s.logChat, text: `🛡 <b>${esc(chatId)}</b>\n${text}`, parse_mode: "HTML", link_preview_options: {is_disabled: true}});
}

async function deleteLater(d: GuardDeps, chatId: string, messageId: number | undefined, afterSec: number) {
  if (!messageId || afterSec <= 0) return;
  await d.db
    .prepare("INSERT OR REPLACE INTO cleanup (chat_id, message_id, at) VALUES (?, ?, ?)")
    .bind(chatId, messageId, (d.now ?? Date.now()) + afterSec * 1000)
    .run();
}

const del = (d: GuardDeps, chatId: string, messageId: number | undefined) =>
  messageId ? d.tg.call("deleteMessage", {chat_id: chatId, message_id: messageId}) : Promise.resolve({ok: false});

async function mute(d: GuardDeps, chatId: string, userId: number, sec: number | null) {
  const until = sec ? Math.floor((d.now ?? Date.now()) / 1000) + sec : 0;
  return d.tg.call("restrictChatMember", {chat_id: chatId, user_id: userId, permissions: LOCKED_PERMS, use_independent_chat_permissions: true, until_date: until});
}
const unmute = (d: GuardDeps, chatId: string, userId: number) =>
  d.tg.call("restrictChatMember", {chat_id: chatId, user_id: userId, permissions: OPEN_PERMS, use_independent_chat_permissions: true});
const ban = (d: GuardDeps, chatId: string, userId: number) => d.tg.call("banChatMember", {chat_id: chatId, user_id: userId});
async function kick(d: GuardDeps, chatId: string, userId: number) {
  const r = await ban(d, chatId, userId);
  if (r.ok) await d.tg.call("unbanChatMember", {chat_id: chatId, user_id: userId, only_if_banned: true});
  return r;
}

const say = (d: GuardDeps, chatId: string, text: string, extra: Record<string, unknown> = {}) =>
  d.tg.call<{message_id: number}>("sendMessage", {chat_id: chatId, text, parse_mode: "HTML", link_preview_options: {is_disabled: true}, ...extra});

/* ---------- warnings ---------- */

export async function addWarn(d: GuardDeps, chatId: string, user: {id: number; first_name?: string}, reason: string, s: GroupSettings): Promise<string> {
  const row = await d.db.prepare("SELECT count, reasons FROM warns WHERE chat_id = ? AND user_id = ?").bind(chatId, String(user.id)).first<{count: number; reasons: string}>();
  const reasons: string[] = row ? JSON.parse(row.reasons) : [];
  reasons.push(reason || "no reason");
  const count = (row?.count ?? 0) + 1;
  if (count >= s.warnLimit) {
    await d.db.prepare("DELETE FROM warns WHERE chat_id = ? AND user_id = ?").bind(chatId, String(user.id)).run();
    if (s.warnAction === "ban") await ban(d, chatId, user.id);
    else if (s.warnAction === "kick") await kick(d, chatId, user.id);
    else await mute(d, chatId, user.id, 86400);
    const what = s.warnAction === "ban" ? "banned" : s.warnAction === "kick" ? "removed" : "muted for 1 day";
    await log(d, chatId, s, `⚠️ ${mention(user)} reached ${s.warnLimit} warnings and was ${what}.`);
    return `⚠️ ${mention(user)} has ${count}/${s.warnLimit} warnings and was <b>${what}</b>.`;
  }
  await d.db
    .prepare("INSERT INTO warns (chat_id, user_id, count, reasons, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(chat_id, user_id) DO UPDATE SET count = excluded.count, reasons = excluded.reasons, updated_at = excluded.updated_at")
    .bind(chatId, String(user.id), count, JSON.stringify(reasons.slice(-10)), d.now ?? Date.now())
    .run();
  await log(d, chatId, s, `⚠️ ${mention(user)} warned (${count}/${s.warnLimit}): ${esc(reason || "no reason")}`);
  return `⚠️ ${mention(user)} warned (${count}/${s.warnLimit})${reason ? `: ${esc(reason)}` : ""}`;
}

/* ---------- joins: verify + welcome ---------- */

const CAPTCHA_EMOJI = ["🍎", "🚀", "🐶", "⚽", "🌙", "🍕", "🎸", "🐳", "🔥", "💎", "🌵", "🎈"];
const CAPTCHA_NAMES: Record<string, string> = {"🍎": "apple", "🚀": "rocket", "🐶": "dog", "⚽": "ball", "🌙": "moon", "🍕": "pizza", "🎸": "guitar", "🐳": "whale", "🔥": "fire", "💎": "diamond", "🌵": "cactus", "🎈": "balloon"};

/** Six emoji, one of them the answer. `rnd` is injectable for tests. */
export function makeCaptcha(rnd: () => number = Math.random): {choices: string[]; answer: number} {
  const pool = [...CAPTCHA_EMOJI];
  const choices: string[] = [];
  while (choices.length < 6) choices.push(pool.splice(Math.floor(rnd() * pool.length), 1)[0]);
  return {choices, answer: Math.floor(rnd() * 6)};
}

async function sendWelcome(d: GuardDeps, chatId: string, title: string, u: any, s: GroupSettings) {
  const links: Link[] = readLinks({links: s.welcomeLinks});
  const rows: unknown[][] = [];
  if (links.length) rows.push(links.map((l) => ({text: l.text, url: l.url})));
  if (s.rules) rows.push([{text: "📜 Rules", callback_data: `gr:${chatId}`}]);
  const r = await say(d, chatId, fillTemplate(s.welcomeText || DEFAULT_WELCOME, u, title), rows.length ? {reply_markup: {inline_keyboard: rows}} : {});
  if (r.ok) await deleteLater(d, chatId, r.result?.message_id, s.welcomeDeleteSec);
}

export async function onJoin(d: GuardDeps, m: Msg, s: GroupSettings, rnd?: () => number): Promise<void> {
  const chatId = String(m.chat.id);
  const title = m.chat.title ?? "";
  if (s.cleanService) await del(d, chatId, m.message_id);
  const adder = m.from;
  const adderIsAdmin = adder ? (await adminIds(d, chatId)).has(adder.id) : false;
  for (const u of m.new_chat_members ?? []) {
    if (u.is_bot) {
      // Bots added by non-admins are removed.
      if (s.antibot && !adderIsAdmin) {
        await kick(d, chatId, u.id);
        await log(d, chatId, s, `🤖 Removed bot @${esc(u.username ?? String(u.id))} added by ${adder ? mention(adder) : "someone"}.`);
      }
      continue;
    }
    if (s.verify && !(adder && adder.id !== u.id && adderIsAdmin)) {
      await mute(d, chatId, u.id, null);
      const c = makeCaptcha(rnd);
      const target = c.choices[c.answer];
      const r = await say(d, chatId, `👋 ${mention(u)}, welcome! Tap the <b>${target} ${CAPTCHA_NAMES[target]}</b> to start chatting.\nYou have ${s.verifyMinutes} minutes.`, {
        reply_markup: {
          inline_keyboard: [0, 1].map((row) => c.choices.slice(row * 3, row * 3 + 3).map((e, i) => ({text: e, callback_data: `v:${u.id}:${row * 3 + i}`}))),
        },
      });
      await d.db
        .prepare("INSERT OR REPLACE INTO captchas (chat_id, user_id, answer, message_id, expires_at) VALUES (?, ?, ?, ?, ?)")
        .bind(chatId, String(u.id), c.answer, r.result?.message_id ?? null, (d.now ?? Date.now()) + s.verifyMinutes * 60_000)
        .run();
      continue;
    }
    if (s.welcome) await sendWelcome(d, chatId, title, u, s);
  }
}

/** Captcha button tapped. */
export async function onVerifyTap(d: GuardDeps, q: any, userId: number, choice: number): Promise<void> {
  const chatId = String(q.message?.chat?.id ?? "");
  const answer = (text: string, alert = false) => d.tg.call("answerCallbackQuery", {callback_query_id: q.id, text, show_alert: alert});
  if (q.from?.id !== userId) return void (await answer("This button isn't for you."));
  const row = await d.db.prepare("SELECT * FROM captchas WHERE chat_id = ? AND user_id = ?").bind(chatId, String(userId)).first<{answer: number; message_id: number | null}>();
  if (!row) return void (await answer("Already done."));
  await d.db.prepare("DELETE FROM captchas WHERE chat_id = ? AND user_id = ?").bind(chatId, String(userId)).run();
  await del(d, chatId, row.message_id ?? q.message?.message_id);
  const s = await getSettings(d.db, chatId, d.now);
  if (row.answer === choice) {
    await unmute(d, chatId, userId);
    await answer("✅ Verified. Welcome!");
    if (s.welcome) await sendWelcome(d, chatId, q.message?.chat?.title ?? "", q.from, s);
  } else {
    await answer("Wrong one. You can join again and retry.", true);
    await kick(d, chatId, userId);
    await log(d, chatId, s, `🚫 ${mention(q.from)} failed the join check and was removed.`);
  }
}

/* ---------- every message: anti-spam ---------- */

/** Checks a message from a non-admin. Returns true if it was removed. */
export async function checkMessage(d: GuardDeps, m: Msg, s: GroupSettings): Promise<boolean> {
  const chatId = String(m.chat.id);
  const u = m.from;
  if (!u) return false;
  const text: string = m.text ?? m.caption ?? "";
  const remove = async (why: string, warn = false) => {
    await del(d, chatId, m.message_id);
    let note = "";
    if (warn) note = await addWarn(d, chatId, u, why, s);
    else await log(d, chatId, s, `🧹 Deleted a message from ${mention(u)}: ${esc(why)}`);
    if (note) {
      const r = await say(d, chatId, note);
      await deleteLater(d, chatId, r.result?.message_id, 60);
    }
    return true;
  };
  const hit = blockedPhrase(text, s);
  if (hit) return remove(`blocked word "${hit}"`, true);
  if (s.antiforward && (m.forward_origin || m.forward_from || m.forward_from_chat)) return remove("forwarded message");
  if (s.antilink) {
    const bad = domainsIn(m).find((dom) => !domainAllowed(dom, s.allowDomains));
    if (bad) return remove(`link to ${bad}`);
  }
  if (s.flood > 0) {
    const now = d.now ?? Date.now();
    const row = await d.db.prepare("SELECT window_start, count FROM flood WHERE chat_id = ? AND user_id = ?").bind(chatId, String(u.id)).first<{window_start: number; count: number}>();
    const fresh = !row || now - row.window_start > 10_000;
    const count = fresh ? 1 : row!.count + 1;
    await d.db
      .prepare("INSERT OR REPLACE INTO flood (chat_id, user_id, window_start, count) VALUES (?, ?, ?, ?)")
      .bind(chatId, String(u.id), fresh ? now : row!.window_start, count)
      .run();
    if (count > s.flood) {
      await del(d, chatId, m.message_id);
      if (count === s.flood + 1) {
        await mute(d, chatId, u.id, 3600);
        const r = await say(d, chatId, `🌊 ${mention(u)} muted for 1h for flooding.`);
        await deleteLater(d, chatId, r.result?.message_id, 120);
        await log(d, chatId, s, `🌊 ${mention(u)} muted 1h for flooding.`);
      }
      return true;
    }
  }
  return false;
}

/* ---------- notes, rules, auto-replies ---------- */

export async function getNote(db: D1Database, chatId: string, name: string) {
  return db.prepare("SELECT * FROM notes WHERE chat_id = ? AND name = ?").bind(chatId, name.toLowerCase()).first<{name: string; text: string; media_type: string | null; media_id: string | null}>();
}

async function sendNote(d: GuardDeps, chatId: string, note: {text: string; media_type: string | null; media_id: string | null}, replyTo?: number) {
  const extra = replyTo ? {reply_to_message_id: replyTo} : {};
  if (note.media_type && note.media_id) {
    const method = note.media_type === "photo" ? "sendPhoto" : note.media_type === "video" ? "sendVideo" : note.media_type === "document" ? "sendDocument" : "sendAnimation";
    const field = note.media_type === "photo" ? "photo" : note.media_type === "video" ? "video" : note.media_type === "document" ? "document" : "animation";
    await d.tg.call(method, {chat_id: chatId, [field]: note.media_id, caption: plain(note.text), parse_mode: "HTML", ...extra});
    return;
  }
  await say(d, chatId, plain(note.text), extra);
}

/** "#ca" anywhere at the start of a message shows the note. Returns true if it answered. */
export async function noteTrigger(d: GuardDeps, m: Msg): Promise<boolean> {
  const t: string = m.text ?? "";
  const mm = /^#([a-z0-9_]{1,32})\b/i.exec(t.trim());
  if (!mm) return false;
  const note = await getNote(d.db, String(m.chat.id), mm[1]);
  if (!note) return false;
  await sendNote(d, String(m.chat.id), note, m.message_id);
  return true;
}

/** Auto-replies: a keyword in a message gets the saved answer (once per 30 s per keyword). */
export async function filterTrigger(d: GuardDeps, m: Msg): Promise<boolean> {
  const chatId = String(m.chat.id);
  const t = ` ${(m.text ?? m.caption ?? "").toLowerCase()} `;
  if (t.trim() === "") return false;
  const rows = (await d.db.prepare("SELECT keyword, reply FROM filters WHERE chat_id = ?").bind(chatId).all<{keyword: string; reply: string}>()).results ?? [];
  for (const f of rows) {
    const re = new RegExp(`(^|[^a-z0-9])${f.keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`);
    if (!re.test(t)) continue;
    const key = `fl:${chatId}:${f.keyword}`;
    const last = await getMeta(d.db, key);
    const now = d.now ?? Date.now();
    if (last && now - last.ts < 30_000) return false;
    await setMeta(d.db, key, "1", now);
    await say(d, chatId, plain(f.reply), {reply_to_message_id: m.message_id});
    return true;
  }
  return false;
}

/* ---------- commands ---------- */

export const GUARD_COMMANDS = [
  {command: "protect", description: "Turn on the recommended protection"},
  {command: "verify", description: "Join check on or off"},
  {command: "welcome", description: "Welcome message on or off"},
  {command: "setwelcome", description: "Set the welcome text"},
  {command: "rules", description: "Show the rules"},
  {command: "setrules", description: "Set the rules"},
  {command: "antilink", description: "Delete links on or off"},
  {command: "antiscam", description: "Delete scam messages on or off"},
  {command: "antiforward", description: "Delete forwards on or off"},
  {command: "flood", description: "Max messages in 10 s (or off)"},
  {command: "cleanservice", description: "Delete join/left notices"},
  {command: "ban", description: "Ban (reply to a message)"},
  {command: "unban", description: "Unban (reply or user id)"},
  {command: "mute", description: "Mute, e.g. /mute 1h (reply)"},
  {command: "unmute", description: "Unmute (reply or user id)"},
  {command: "kick", description: "Remove (reply)"},
  {command: "warn", description: "Warn (reply)"},
  {command: "warns", description: "Warnings of someone (reply)"},
  {command: "resetwarns", description: "Clear warnings (reply)"},
  {command: "purge", description: "Delete from the replied message"},
  {command: "save", description: "Save a note: /save ca 0x…"},
  {command: "notes", description: "List notes"},
  {command: "filter", description: "Auto-reply: /filter chart https://…"},
  {command: "filters", description: "List auto-replies"},
  {command: "schedule", description: "Repeat a post: /schedule 6h text"},
  {command: "schedules", description: "List repeating posts"},
  {command: "setlog", description: "Send the admin log to a channel"},
  {command: "id", description: "Show chat and user ids"},
  {command: "protection", description: "Show protection settings"},
];

const ADMIN_ONLY = new Set([
  "protect", "verify", "welcome", "setwelcome", "welcomebuttons", "welcomedelete", "setrules", "clearrules", "antilink", "allowlink", "removelink", "antiscam", "antiforward",
  "flood", "cleanservice", "antibot", "block", "unblock", "blocklist", "warnlimit", "warnaction", "ban", "unban", "mute", "unmute", "kick", "warn", "unwarn", "resetwarns",
  "purge", "save", "delnote", "filter", "stopfilter", "schedule", "unschedule", "schedules", "setlog", "protection",
]);
const ANYONE = new Set(["rules", "notes", "get", "filters", "warns", "id"]);
export const isGuardCommand = (cmd: string) => ADMIN_ONLY.has(cmd) || ANYONE.has(cmd);

const done = async (p: Promise<unknown>) => {
  await p;
  return true;
};
const ON = /^(on|yes|enable|1)$/i;
const OFF = /^(off|no|disable|0)$/i;

/** Who the command is about: the replied-to person, or a numeric id. */
function targetOf(m: Msg, args: string[]): {user: {id: number; first_name?: string; username?: string}; rest: string[]} | null {
  const r = m.reply_to_message;
  if (r?.from && !r.from.is_bot) return {user: r.from, rest: args};
  if (r?.sender_chat) return null;
  if (args[0] && /^\d{3,15}$/.test(args[0])) return {user: {id: Number(args[0])}, rest: args.slice(1)};
  return null;
}

function protectionText(s: GroupSettings): string {
  const on = (v: boolean) => (v ? "✅" : "❌");
  return [
    "🛡 <b>Protection</b>",
    `${on(s.verify)} Join check (${s.verifyMinutes} min) · ${on(s.antibot)} Block bots added by members`,
    `${on(s.welcome)} Welcome${s.welcomeDeleteSec ? ` (deleted after ${s.welcomeDeleteSec}s)` : ""}`,
    `${on(s.antilink)} Anti-link (allowed: ${s.allowDomains.map(esc).join(", ") || "none"})`,
    `${on(s.antiscam)} Anti-scam · ${on(s.antiforward)} Anti-forward · ${on(s.cleanService)} Clean join/left`,
    `${s.flood ? "✅" : "❌"} Flood limit${s.flood ? `: ${s.flood} messages / 10s` : ""}`,
    `⚠️ Warnings: ${s.warnLimit} → ${s.warnAction}`,
    `🚫 Blocked words: ${s.blocklist.length ? s.blocklist.map(esc).join(", ") : "none"}`,
    `📜 Rules: ${s.rules ? "set" : "not set"} · 🗒 Log: ${s.logChat ? esc(s.logChat) : "off"}`,
  ].join("\n");
}

/**
 * Handles a group-tools command. Returns true if it was one.
 * `isAdmin` has been checked by the caller for admin-only commands.
 */
export async function guardCommand(d: GuardDeps, m: Msg, cmd: string, args: string[], rest: string, isAdmin: boolean): Promise<boolean> {
  if (!isGuardCommand(cmd)) return false;
  const chatId = String(m.chat.id);
  const reply = (text: string, extra: Record<string, unknown> = {}) => say(d, chatId, text, extra);
  if (ADMIN_ONLY.has(cmd) && !isAdmin) {
    await reply("Only admins can do this.", {reply_to_message_id: m.message_id});
    return true;
  }
  const s = await getSettings(d.db, chatId, d.now);
  const set = async (patch: Partial<GroupSettings>, msg: string) => {
    await saveSettings(d.db, chatId, patch, d.now);
    await reply(msg);
  };
  const toggle = async (key: keyof GroupSettings, label: string) => {
    if (ON.test(args[0] ?? "")) return set({[key]: true} as Partial<GroupSettings>, `✅ ${label}: on`);
    if (OFF.test(args[0] ?? "")) return set({[key]: false} as Partial<GroupSettings>, `${label}: off`);
    await reply(`Send /${cmd} on or /${cmd} off. Now: ${s[key] ? "on" : "off"}.`);
  };
  switch (cmd) {
    case "id":
      await reply(`Chat id: <code>${esc(chatId)}</code>${m.reply_to_message?.from ? `\nUser id: <code>${m.reply_to_message.from.id}</code>` : m.from ? `\nYour id: <code>${m.from.id}</code>` : ""}`);
      return true;
    case "protection":
      await reply(protectionText(s));
      return true;
    case "protect":
      await set(
        {verify: true, antibot: true, antiscam: true, antilink: true, cleanService: true, flood: s.flood || 6},
        "🛡 <b>Protection on</b>: join check, block bots, anti-scam, anti-link (X, Roadster, memeko and CoreScan links allowed), flood limit 6 per 10s, clean join/left.\nMake me admin with Delete, Ban and Restrict rights.",
      );
      return true;
    case "verify": {
      const mins = Number(args[1]);
      if (ON.test(args[0] ?? "") && mins >= 1 && mins <= 60) return done(set({verify: true, verifyMinutes: mins}, `✅ Join check on (${mins} min).`));
      await toggle("verify", "Join check");
      return true;
    }
    case "antibot":
      await toggle("antibot", "Block bots added by members");
      return true;
    case "welcome":
      await toggle("welcome", "Welcome message");
      return true;
    case "setwelcome": {
      const t = rest || m.reply_to_message?.text || "";
      if (!t) return done(reply("Send /setwelcome with the text. You can use {mention}, {name}, {username} and {group}."));
      await set({welcomeText: /^(reset|default)$/i.test(t) ? DEFAULT_WELCOME : plain(t), welcome: true}, "✅ Welcome text saved and turned on.");
      return true;
    }
    case "welcomebuttons": {
      if (OFF.test(rest)) return done(set({welcomeLinks: "[]"}, "Welcome buttons removed."));
      const l = parseLinks(rest);
      if (!l) return done(reply("Send up to 3 lines like <code>Website - https://roadsterx.site</code>."));
      await set({welcomeLinks: JSON.stringify(l)}, `✅ Welcome buttons: ${l.map((x) => esc(x.text)).join(", ")}`);
      return true;
    }
    case "welcomedelete": {
      const sec = OFF.test(args[0] ?? "") ? 0 : (parseDuration(args[0]) ?? Number(args[0]));
      if (!Number.isFinite(sec) || sec < 0 || sec > 86400) return done(reply("Send /welcomedelete 60 (seconds), 5m, or off."));
      await set({welcomeDeleteSec: sec}, sec ? `✅ Welcome messages are deleted after ${durationText(Math.max(sec, 60))}.` : "Welcome messages stay.");
      return true;
    }
    case "rules":
      await reply(s.rules ? `📜 <b>Rules</b>\n\n${s.rules}` : "No rules set yet. Admins: /setrules …", {reply_to_message_id: m.message_id});
      return true;
    case "setrules": {
      const t = rest || m.reply_to_message?.text || "";
      if (!t) return done(reply("Send /setrules with the rules, or reply to a message with /setrules."));
      await set({rules: plain(t)}, "✅ Rules saved. Anyone can see them with /rules.");
      return true;
    }
    case "clearrules":
      await set({rules: ""}, "Rules removed.");
      return true;
    case "antilink":
      await toggle("antilink", "Anti-link");
      return true;
    case "allowlink":
    case "removelink": {
      const dom = (args[0] ?? "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(dom)) return done(reply(`Send /${cmd} example.com`));
      const list = cmd === "allowlink" ? [...new Set([...s.allowDomains, dom])] : s.allowDomains.filter((x) => x !== dom);
      await set({allowDomains: list}, `✅ Allowed links: ${list.map(esc).join(", ") || "none"}`);
      return true;
    }
    case "antiscam":
      await toggle("antiscam", "Anti-scam");
      return true;
    case "antiforward":
      await toggle("antiforward", "Anti-forward");
      return true;
    case "cleanservice":
      await toggle("cleanService", "Delete join/left notices");
      return true;
    case "flood": {
      if (OFF.test(args[0] ?? "")) return done(set({flood: 0}, "Flood limit off."));
      const n = Number(args[0]);
      if (!Number.isInteger(n) || n < 3 || n > 50) return done(reply("Send /flood 6 (messages per 10 seconds, 3–50) or /flood off."));
      await set({flood: n}, `✅ Flood limit: ${n} messages per 10 seconds (then muted 1h).`);
      return true;
    }
    case "block":
    case "unblock": {
      const w = rest.toLowerCase().trim();
      if (!w || w.length > 60) return done(reply(`Send /${cmd} word or phrase`));
      const list = cmd === "block" ? [...new Set([...s.blocklist, w])].slice(0, 200) : s.blocklist.filter((x) => x !== w);
      await set({blocklist: list}, cmd === "block" ? `🚫 Blocked: "${esc(w)}" (deleted + warning)` : `Unblocked "${esc(w)}".`);
      return true;
    }
    case "blocklist":
      await reply(s.blocklist.length ? `🚫 Blocked words:\n${s.blocklist.map((w) => `• ${esc(w)}`).join("\n")}` : "No blocked words. Add with /block word");
      return true;
    case "warnlimit": {
      const n = Number(args[0]);
      if (!Number.isInteger(n) || n < 1 || n > 20) return done(reply("Send /warnlimit 3"));
      await set({warnLimit: n}, `✅ ${n} warnings → ${s.warnAction}.`);
      return true;
    }
    case "warnaction": {
      const a = (args[0] ?? "").toLowerCase();
      if (a !== "mute" && a !== "kick" && a !== "ban") return done(reply("Send /warnaction mute, kick or ban"));
      await set({warnAction: a}, `✅ ${s.warnLimit} warnings → ${a}.`);
      return true;
    }
    case "setlog": {
      if (OFF.test(args[0] ?? "")) return done(set({logChat: null}, "Admin log off."));
      const target = args[0] ?? "";
      if (!/^(-?\d{5,20}|@[A-Za-z0-9_]{4,32})$/.test(target)) {
        return done(reply("Add me to a private channel as admin, send /id there to get its id, then send /setlog -100… here."));
      }
      const test = await d.tg.call("sendMessage", {chat_id: target, text: `🗒 Admin log for ${esc(m.chat.title ?? chatId)} is on.`, parse_mode: "HTML"});
      if (!test.ok) return done(reply("I can't post there. Make me admin of that channel first."));
      await set({logChat: target}, "✅ Admin log on.");
      return true;
    }
    case "ban":
    case "unban":
    case "mute":
    case "unmute":
    case "kick":
    case "warn":
    case "unwarn":
    case "resetwarns":
    case "warns": {
      const t = targetOf(m, args);
      if (!t) return done(reply(`Reply to the person's message with /${cmd}${cmd === "mute" ? " 1h" : ""}, or add their user id.`));
      if (["ban", "mute", "kick", "warn"].includes(cmd) && (await adminIds(d, chatId)).has(t.user.id)) return done(reply("I can't do that to an admin."));
      const by = m.from ? mention(m.from) : "an admin";
      const reason = t.rest.filter((a) => !parseDuration(a)).join(" ").slice(0, 200);
      if (cmd === "warns") {
        const row = await d.db.prepare("SELECT count, reasons FROM warns WHERE chat_id = ? AND user_id = ?").bind(chatId, String(t.user.id)).first<{count: number; reasons: string}>();
        const list: string[] = row ? JSON.parse(row.reasons) : [];
        await reply(row ? `⚠️ ${mention(t.user)}: ${row.count}/${s.warnLimit}\n${list.map((r) => `• ${esc(r)}`).join("\n")}` : `${mention(t.user)} has no warnings.`);
        return true;
      }
      if (!isAdmin) return done(reply("Only admins can do this."));
      if (cmd === "warn") {
        await reply(await addWarn(d, chatId, t.user, reason, s));
        return true;
      }
      if (cmd === "unwarn" || cmd === "resetwarns") {
        if (cmd === "resetwarns") await d.db.prepare("DELETE FROM warns WHERE chat_id = ? AND user_id = ?").bind(chatId, String(t.user.id)).run();
        else await d.db.prepare("UPDATE warns SET count = MAX(0, count - 1) WHERE chat_id = ? AND user_id = ?").bind(chatId, String(t.user.id)).run();
        await reply(`✅ ${cmd === "resetwarns" ? "Warnings cleared" : "One warning removed"} for ${mention(t.user)}.`);
        return true;
      }
      let r: {ok: boolean; description?: string};
      let what = "";
      if (cmd === "ban") {
        r = await ban(d, chatId, t.user.id);
        what = `🔨 ${mention(t.user)} banned by ${by}`;
      } else if (cmd === "unban") {
        r = await d.tg.call("unbanChatMember", {chat_id: chatId, user_id: t.user.id, only_if_banned: true});
        what = `✅ ${mention(t.user)} unbanned by ${by}`;
      } else if (cmd === "kick") {
        r = await kick(d, chatId, t.user.id);
        what = `👢 ${mention(t.user)} removed by ${by}`;
      } else if (cmd === "mute") {
        const sec = parseDuration(t.rest.find((a) => parseDuration(a)) ?? "") ?? null;
        r = await mute(d, chatId, t.user.id, sec);
        what = `🔇 ${mention(t.user)} muted ${sec ? `for ${durationText(sec)}` : "until unmuted"} by ${by}`;
      } else {
        r = await unmute(d, chatId, t.user.id);
        what = `🔊 ${mention(t.user)} unmuted by ${by}`;
      }
      if (!r.ok) return done(reply(`I couldn't: ${esc(r.description ?? "missing admin rights")}. Make me admin with Ban and Restrict rights.`));
      const line = `${what}${reason ? `\nReason: ${esc(reason)}` : ""}`;
      await reply(line);
      await log(d, chatId, s, line);
      return true;
    }
    case "purge": {
      const from = m.reply_to_message?.message_id;
      if (!from) return done(reply("Reply to the first message to delete with /purge."));
      const ids: number[] = [];
      for (let i = from; i <= m.message_id && ids.length < 300; i++) ids.push(i);
      for (let i = 0; i < ids.length; i += 100) await d.tg.call("deleteMessages", {chat_id: chatId, message_ids: ids.slice(i, i + 100)});
      const r = await reply(`🧹 Deleted ${ids.length} messages.`);
      await deleteLater(d, chatId, r.result?.message_id, 10);
      await log(d, chatId, s, `🧹 ${m.from ? mention(m.from) : "An admin"} purged ${ids.length} messages.`);
      return true;
    }
    case "save": {
      const name = (args[0] ?? "").toLowerCase().replace(/^#/, "");
      const r = m.reply_to_message;
      const text = rest.slice(args[0]?.length ?? 0).trim() || r?.text || r?.caption || "";
      const media = r?.photo?.length ? ["photo", r.photo[r.photo.length - 1].file_id] : r?.animation ? ["animation", r.animation.file_id] : r?.video ? ["video", r.video.file_id] : r?.document ? ["document", r.document.file_id] : null;
      if (!/^[a-z0-9_]{1,32}$/.test(name) || (!text && !media)) return done(reply("Send /save name text, or reply to a message with /save name.\nThen anyone types <code>#name</code> to see it."));
      await d.db
        .prepare("INSERT OR REPLACE INTO notes (chat_id, name, text, media_type, media_id) VALUES (?, ?, ?, ?, ?)")
        .bind(chatId, name, text.slice(0, 3500), media?.[0] ?? null, media?.[1] ?? null)
        .run();
      await reply(`✅ Saved. Type <code>#${name}</code> or /get ${name}.`);
      return true;
    }
    case "get": {
      const note = args[0] ? await getNote(d.db, chatId, args[0].replace(/^#/, "")) : null;
      if (!note) return done(reply("No note with that name. See /notes"));
      await sendNote(d, chatId, note, m.message_id);
      return true;
    }
    case "delnote": {
      await d.db.prepare("DELETE FROM notes WHERE chat_id = ? AND name = ?").bind(chatId, (args[0] ?? "").toLowerCase().replace(/^#/, "")).run();
      await reply("Note removed.");
      return true;
    }
    case "notes": {
      const rows = (await d.db.prepare("SELECT name FROM notes WHERE chat_id = ? ORDER BY name").bind(chatId).all<{name: string}>()).results ?? [];
      await reply(rows.length ? `🗒 <b>Notes</b> (type #name)\n${rows.map((r) => `#${r.name}`).join(" · ")}` : "No notes yet. Admins: /save ca 0x…");
      return true;
    }
    case "filter": {
      const kw = (args[0] ?? "").toLowerCase();
      const text = rest.slice(args[0]?.length ?? 0).trim() || m.reply_to_message?.text || "";
      if (!kw || kw.length > 40 || !text) return done(reply("Send /filter keyword answer, e.g. <code>/filter chart https://roadsterx.site/token/0x…</code>"));
      const n = await d.db.prepare("SELECT COUNT(*) AS n FROM filters WHERE chat_id = ?").bind(chatId).first<{n: number}>();
      if ((n?.n ?? 0) >= 100) return done(reply("Max 100 auto-replies."));
      await d.db.prepare("INSERT OR REPLACE INTO filters (chat_id, keyword, reply) VALUES (?, ?, ?)").bind(chatId, kw, text.slice(0, 3500)).run();
      await reply(`✅ When someone writes "${esc(kw)}", I'll answer.`);
      return true;
    }
    case "stopfilter": {
      await d.db.prepare("DELETE FROM filters WHERE chat_id = ? AND keyword = ?").bind(chatId, (args[0] ?? "").toLowerCase()).run();
      await reply("Auto-reply removed.");
      return true;
    }
    case "filters": {
      const rows = (await d.db.prepare("SELECT keyword FROM filters WHERE chat_id = ? ORDER BY keyword").bind(chatId).all<{keyword: string}>()).results ?? [];
      await reply(rows.length ? `💬 <b>Auto-replies</b>\n${rows.map((r) => `• ${esc(r.keyword)}`).join("\n")}` : "No auto-replies yet. Admins: /filter keyword answer");
      return true;
    }
    case "schedule": {
      const sec = parseDuration(args[0]);
      const text = rest.slice(args[0]?.length ?? 0).trim() || m.reply_to_message?.text || "";
      if (!sec || sec < 1800 || !text) return done(reply("Send /schedule 6h your message (every 30m or more)."));
      const n = await d.db.prepare("SELECT COUNT(*) AS n FROM schedules WHERE chat_id = ?").bind(chatId).first<{n: number}>();
      if ((n?.n ?? 0) >= 10) return done(reply("Max 10 repeating posts. Remove one with /unschedule id."));
      const now = d.now ?? Date.now();
      await d.db.prepare("INSERT INTO schedules (chat_id, text, every_min, next_at) VALUES (?, ?, ?, ?)").bind(chatId, text.slice(0, 3500), Math.round(sec / 60), now + sec * 1000).run();
      await reply(`✅ I'll post it every ${durationText(sec)}. See /schedules`);
      return true;
    }
    case "schedules": {
      const rows = (await d.db.prepare("SELECT id, text, every_min FROM schedules WHERE chat_id = ? ORDER BY id").bind(chatId).all<{id: number; text: string; every_min: number}>()).results ?? [];
      await reply(rows.length ? `⏰ <b>Repeating posts</b>\n${rows.map((r) => `#${r.id} every ${durationText(r.every_min * 60)}: ${esc(r.text.slice(0, 50))}${r.text.length > 50 ? "…" : ""}`).join("\n")}\nRemove: /unschedule id` : "No repeating posts. /schedule 6h text");
      return true;
    }
    case "unschedule": {
      await d.db.prepare("DELETE FROM schedules WHERE chat_id = ? AND id = ?").bind(chatId, Number((args[0] ?? "").replace(/^#/, ""))).run();
      await reply("Removed.");
      return true;
    }
  }
  return false;
}

/* ---------- every minute ---------- */

/** Removes people who didn't pass the join check in time, deletes timed messages, posts scheduled messages. */
export async function guardCron(d: GuardDeps, now = Date.now()): Promise<void> {
  const late = (await d.db.prepare("SELECT * FROM captchas WHERE expires_at <= ? LIMIT 50").bind(now).all<{chat_id: string; user_id: string; message_id: number | null}>()).results ?? [];
  for (const c of late) {
    await d.db.prepare("DELETE FROM captchas WHERE chat_id = ? AND user_id = ?").bind(c.chat_id, c.user_id).run();
    await del(d, c.chat_id, c.message_id ?? undefined);
    await kick(d, c.chat_id, Number(c.user_id));
    const s = await getSettings(d.db, c.chat_id, now);
    await log(d, c.chat_id, s, `⏱ <a href="tg://user?id=${c.user_id}">${c.user_id}</a> didn't pass the join check in time and was removed.`);
  }
  const old = (await d.db.prepare("SELECT * FROM cleanup WHERE at <= ? LIMIT 100").bind(now).all<{chat_id: string; message_id: number}>()).results ?? [];
  for (const o of old) {
    await d.db.prepare("DELETE FROM cleanup WHERE chat_id = ? AND message_id = ?").bind(o.chat_id, o.message_id).run();
    await del(d, o.chat_id, o.message_id);
  }
  const due = (await d.db.prepare("SELECT * FROM schedules WHERE next_at <= ? LIMIT 50").bind(now).all<{id: number; chat_id: string; text: string; every_min: number}>()).results ?? [];
  for (const s of due) {
    await d.db.prepare("UPDATE schedules SET next_at = ? WHERE id = ?").bind(now + s.every_min * 60_000, s.id).run();
    const r = await say(d, s.chat_id, plain(s.text));
    if (!r.ok && (r as {error_code?: number}).error_code === 403) await d.db.prepare("DELETE FROM schedules WHERE chat_id = ?").bind(s.chat_id).run();
  }
  // Old flood counters.
  await d.db.prepare("DELETE FROM flood WHERE window_start < ?").bind(now - 60_000).run();
}

/* ---------- private settings menu (buttons) ---------- */

const TOGGLE_KEYS: [keyof GroupSettings, string][] = [
  ["verify", "Join check"],
  ["welcome", "Welcome"],
  ["antilink", "Anti-link"],
  ["antiscam", "Anti-scam"],
  ["antiforward", "Anti-forward"],
  ["cleanService", "Clean join/left"],
  ["antibot", "Block bots"],
];

export function guardKeyboard(chatId: string, s: GroupSettings) {
  const b = (k: string, label: string) => ({text: label, callback_data: `gt:${chatId}:${k}`});
  const rows: {text: string; callback_data: string}[][] = [];
  for (let i = 0; i < TOGGLE_KEYS.length; i += 2) {
    rows.push(TOGGLE_KEYS.slice(i, i + 2).map(([k, label]) => b(k, `${s[k] ? "✅" : "❌"} ${label}`)));
  }
  rows.push([b("flood", `🌊 Flood ${s.flood ? `${s.flood}/10s` : "off"}`), b("warn", `⚠️ ${s.warnLimit} warns → ${s.warnAction}`)]);
  rows.push([{text: "🔙 Back", callback_data: `c:list:${chatId}`}]);
  return {inline_keyboard: rows};
}

export function guardMenuText(title: string, s: GroupSettings): string {
  return `${protectionText(s)}\n\n<b>${esc(title)}</b>: tap to switch. Text settings (welcome, rules, notes, auto-replies, repeating posts) are commands in the group: see /help.`;
}

const FLOOD_STEPS = [0, 5, 8, 12];
const WARN_STEPS: [number, GroupSettings["warnAction"]][] = [
  [3, "mute"],
  [3, "kick"],
  [3, "ban"],
  [5, "mute"],
];

/** A protection button in the private menu. The caller checks the person is an admin. */
export async function guardToggle(db: D1Database, chatId: string, key: string, now = Date.now()): Promise<GroupSettings | null> {
  const s = await getSettings(db, chatId, now);
  if (key === "flood") {
    const i = FLOOD_STEPS.indexOf(s.flood);
    return saveSettings(db, chatId, {flood: FLOOD_STEPS[(i + 1) % FLOOD_STEPS.length]}, now);
  }
  if (key === "warn") {
    const i = WARN_STEPS.findIndex(([n, a]) => n === s.warnLimit && a === s.warnAction);
    const [n, a] = WARN_STEPS[(i + 1) % WARN_STEPS.length];
    return saveSettings(db, chatId, {warnLimit: n, warnAction: a}, now);
  }
  if (!TOGGLE_KEYS.some(([k]) => k === key)) return null;
  return saveSettings(db, chatId, {[key]: !s[key as keyof GroupSettings]} as Partial<GroupSettings>, now);
}
