// Raids: rally the chat to like / repost / reply to an X post, with live progress and an optional chat lock.
import {getMeta, setMeta} from "./db";
import {esc} from "./format";
import type {Telegram} from "./telegram";

export interface Targets {
  likes: number;
  retweets: number;
  replies: number;
  bookmarks: number;
}

export interface Raid extends Targets {
  id: number;
  chat_id: string;
  tweet_id: string;
  tweet_url: string;
  t_likes: number;
  t_retweets: number;
  t_replies: number;
  t_bookmarks: number;
  message_id: number | null;
  lock: number;
  saved_perms: string | null;
  started_at: number;
  ends_at: number;
  status: "active" | "done" | "ended" | "expired";
  updated_at: number;
}

export const DEFAULT_TARGETS: Targets = {likes: 20, retweets: 10, replies: 10, bookmarks: 0};
export const DEFAULT_MINUTES = 30;
export const MAX_MINUTES = 180;
/** How often a running raid checks X. */
export const RAID_POLL_MS = 15_000;
/** The raid card is edited at most this often, so buy alerts keep Telegram's per-chat limit. */
export const RAID_RENDER_MS = 30_000;

/** A running raid stays the newest message: when others are below it, the card moves down, at most this often. */
export const RAID_MOVE_MS = 30_000;

export interface RaidRequest {
  tweetId: string;
  url: string;
  targets: Targets;
  minutes: number;
  lock: boolean;
}

export interface RaidOptions {
  targets: Targets;
  minutes: number;
  lock: boolean;
}
export const DEFAULT_OPTIONS: RaidOptions = {targets: DEFAULT_TARGETS, minutes: DEFAULT_MINUTES, lock: false};

const LINK_RE = /(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15}|i(?:\/web)?)\/status(?:es)?\/(\d{5,25})/i;

/** Finds the first X post link in any text. */
export function findPost(text: string): {tweetId: string; url: string} | null {
  const m = LINK_RE.exec(text ?? "");
  if (!m) return null;
  return {tweetId: m[2], url: `https://x.com/${/^i(\/web)?$/i.test(m[1]) ? "i/web" : m[1]}/status/${m[2]}`};
}

/** Reads targets and options: `50 30 20 10 45m lock` (likes, reposts, replies, bookmarks), or likes=50 rt=20 ... */
export function parseOptions(args: string[], base: RaidOptions = DEFAULT_OPTIONS): RaidOptions | {error: string} {
  const targets: Targets = {...base.targets};
  const order: (keyof Targets)[] = ["likes", "retweets", "replies", "bookmarks"];
  const named: Record<string, keyof Targets> = {likes: "likes", like: "likes", l: "likes", rt: "retweets", rts: "retweets", reposts: "retweets", repost: "retweets", retweets: "retweets", r: "retweets", replies: "replies", reply: "replies", c: "replies", comments: "replies", bookmarks: "bookmarks", bm: "bookmarks", b: "bookmarks"};
  let pos = 0;
  let minutes = base.minutes;
  let lock = base.lock;
  for (const a of args) {
    if (/^lock$/i.test(a)) {
      lock = true;
      continue;
    }
    if (/^(nolock|unlock|open)$/i.test(a)) {
      lock = false;
      continue;
    }
    const dur = /^(\d{1,3})(m|min|mins|h)$/i.exec(a);
    if (dur) {
      minutes = Number(dur[1]) * (dur[2].toLowerCase() === "h" ? 60 : 1);
      continue;
    }
    const kv = /^([a-z]+)[=:](\d{1,6})$/i.exec(a);
    if (kv && named[kv[1].toLowerCase()]) {
      targets[named[kv[1].toLowerCase()]] = Number(kv[2]);
      continue;
    }
    if (/^\d{1,6}$/.test(a) && pos < order.length) {
      targets[order[pos++]] = Number(a);
      continue;
    }
    return {error: `I didn't understand "${esc(a)}". Example: <code>50 30 20 10 30m lock</code> (likes, reposts, replies, bookmarks, time, lock)`};
  }
  if (!targets.likes && !targets.retweets && !targets.replies && !targets.bookmarks) return {error: "Set at least one target above 0."};
  if (minutes < 1 || minutes > MAX_MINUTES) return {error: `A raid can run 1 to ${MAX_MINUTES} minutes.`};
  return {targets, minutes, lock};
}

/** Reads `/raid <link> [likes] [reposts] [replies] [bookmarks] [30m] [lock]`. */
export function parseRaid(args: string[], base: RaidOptions = DEFAULT_OPTIONS): RaidRequest | {error: string} {
  const linkArg = args.find((a) => findPost(a));
  const post = linkArg ? findPost(linkArg) : null;
  if (!post) return {error: "Send it with the X post link, like:\n<code>/raid https://x.com/Roadcoredao/status/123 50 30 20</code>\n(likes, reposts, replies, bookmarks)"};
  const o = parseOptions(args.filter((a) => a !== linkArg), base);
  if ("error" in o) return o;
  return {...post, ...o};
}

/** The chat's own default raid targets (set with /raidset). */
export async function chatRaidDefaults(db: D1Database, chatId: string): Promise<RaidOptions> {
  const row = await getMeta(db, `raiddef:${chatId}`);
  try {
    return row ? {...DEFAULT_OPTIONS, ...(JSON.parse(row.value) as RaidOptions)} : DEFAULT_OPTIONS;
  } catch {
    return DEFAULT_OPTIONS;
  }
}

export const optionsText = (o: RaidOptions) =>
  `❤️ ${o.targets.likes} · 🔁 ${o.targets.retweets} · 💬 ${o.targets.replies}${o.targets.bookmarks ? ` · 🔖 ${o.targets.bookmarks}` : ""} · ⏱ ${o.minutes}m${o.lock ? " · 🔒" : ""}`;

/** The raid lengths an admin can pick with one tap. */
export const TIMES = [20, 30, 60];
const timeText = (m: number) => (m % 60 ? `${m} min` : m === 60 ? "1 hour" : `${m / 60} hours`);

/** The reply when someone posts an X link: what the post has now, how long, and Start Raid buttons. */
export function offerText(counts: Counts | null, o: RaidOptions): string {
  return [
    "⚔️ <b>Raid this post?</b>",
    counts ? `Now: ❤️ ${counts.likes} · 🔁 ${counts.retweets} · 💬 ${counts.replies}${counts.bookmarks ? ` · 🔖 ${counts.bookmarks}` : ""}` : "",
    `Targets: ${optionsText(o).replace(/ · ⏱ \d+m/, "")}`,
    "<i>Admins: choose how long, then start.</i>",
  ]
    .filter(Boolean)
    .join("\n");
}

/** The picked time travels in the buttons, so nothing has to be saved while an admin decides. */
export function offerButtons(tweetId: string, minutes: number, own = minutes) {
  const times = [...new Set([...TIMES, own])].sort((a, b) => a - b);
  return {
    inline_keyboard: [
      times.map((t) => ({text: `${t === minutes ? "✅" : "⏱"} ${timeText(t)}`, callback_data: `r:t:${tweetId}:${t}`})),
      [
        {text: "⚔️ Start Raid", callback_data: `r:s:${tweetId}:${minutes}`},
        {text: "🔒 Raid + Lock", callback_data: `r:l:${tweetId}:${minutes}`},
      ],
      [
        {text: "🔥 Double targets", callback_data: `r:d:${tweetId}:${minutes}`},
        {text: "✖️ Dismiss", callback_data: `r:x:${tweetId}`},
      ],
    ],
  };
}

/** True when the words say how long the raid runs, like 20m or 1h. */
export const hasTime = (args: string[]) => args.some((a) => /^\d{1,3}(m|min|mins|h)$/i.test(a));

/* ---------- live counts (free public X mirrors, no API key) ---------- */

export type Counts = Targets;

async function getJson(url: string): Promise<any | null> {
  try {
    const r = await fetch(url, {headers: {accept: "application/json", "user-agent": "RoadsterBuyBot/1.0"}, signal: AbortSignal.timeout(5000)});
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);

/** Likes, reposts, replies, bookmarks of a post. fxtwitter first, vxtwitter as backup. Null if neither answers. */
export async function fetchCounts(tweetId: string): Promise<Counts | null> {
  const fx = await getJson(`https://api.fxtwitter.com/status/${tweetId}`);
  const t = fx?.tweet;
  if (t && n(t.likes) !== null) {
    return {likes: n(t.likes)!, retweets: n(t.retweets) ?? 0, replies: n(t.replies) ?? 0, bookmarks: n(t.bookmarks) ?? 0};
  }
  const vx = await getJson(`https://api.vxtwitter.com/Twitter/status/${tweetId}`);
  if (vx && n(vx.likes) !== null) return {likes: n(vx.likes)!, retweets: n(vx.retweets) ?? 0, replies: n(vx.replies) ?? 0, bookmarks: 0};
  return null;
}

/* ---------- the raid card ---------- */

const KEYS: [keyof Targets, string, string][] = [
  ["likes", "❤️", "Likes"],
  ["retweets", "🔁", "Reposts"],
  ["replies", "💬", "Replies"],
  ["bookmarks", "🔖", "Bookmarks"],
];

export function bar(have: number, want: number, width = 10): string {
  const p = want > 0 ? Math.min(1, have / want) : 1;
  const full = Math.round(p * width);
  return "▰".repeat(full) + "▱".repeat(width - full);
}

export function isDone(r: Raid): boolean {
  return KEYS.every(([k]) => r[k] >= target(r, k));
}

const target = (r: Raid, k: keyof Targets): number => Number(r[`t_${k}` as keyof Raid] ?? 0);
const mins = (ms: number) => Math.max(0, Math.ceil(ms / 60_000));

export function raidText(r: Raid, now = Date.now()): string {
  const head =
    r.status === "active"
      ? "⚔️ <b>RAID IN PROGRESS</b> ⚔️"
      : r.status === "done"
        ? "✅ <b>RAID COMPLETE</b> ✅"
        : r.status === "expired"
          ? "⌛ <b>RAID TIME UP</b>"
          : "🛑 <b>RAID CANCELLED</b>";
  const lines = [head, "", `🎯 <a href="${esc(r.tweet_url)}">Open the post</a>`, ""];
  for (const [k, icon, label] of KEYS) {
    const want = target(r, k);
    if (!want) continue;
    const have = r[k];
    lines.push(`${icon} <b>${label}</b> ${have.toLocaleString("en-US")} / ${want.toLocaleString("en-US")} ${have >= want ? "✅" : ""}`.trimEnd());
    lines.push(bar(have, want));
  }
  lines.push("");
  if (r.status === "active") {
    lines.push(`⏱ ${mins(r.ends_at - now)} min left${r.lock ? " · 🔒 Chat locked until the raid is done" : ""}`);
    lines.push("Tap the buttons, then come back. Counts update by themselves.");
  } else if (r.status === "done") {
    lines.push(`🏆 Done in ${mins(r.updated_at - r.started_at)} min. Thanks, raiders!`);
  }
  if (!r.updated_at || r.updated_at === r.started_at) lines.push("<i>Live counts may take a minute to show.</i>");
  return lines.join("\n");
}

export function raidButtons(r: Raid) {
  const id = r.tweet_id;
  return {
    inline_keyboard: [
      [
        {text: "❤️ Like", url: `https://x.com/intent/like?tweet_id=${id}`},
        {text: "🔁 Repost", url: `https://x.com/intent/retweet?tweet_id=${id}`},
      ],
      [
        {text: "💬 Reply", url: `https://x.com/intent/tweet?in_reply_to=${id}`},
        {text: "🔗 Open post", url: r.tweet_url},
      ],
      [{text: "🛑 Cancel raid (admins)", callback_data: `rc:${r.id}`}],
    ],
  };
}

/* ---------- lock / unlock ---------- */

export const LOCKED_PERMS = {
  can_send_messages: false,
  can_send_audios: false,
  can_send_documents: false,
  can_send_photos: false,
  can_send_videos: false,
  can_send_video_notes: false,
  can_send_voice_notes: false,
  can_send_polls: false,
  can_send_other_messages: false,
  can_add_web_page_previews: false,
};
export const OPEN_PERMS = Object.fromEntries(Object.keys(LOCKED_PERMS).map((k) => [k, true]));

/** Locks the chat; returns the old permissions to put back later, or null if the bot isn't allowed. */
async function lockChat(tg: Telegram, chatId: string): Promise<string | null> {
  const chat = await tg.call<any>("getChat", {chat_id: chatId});
  const before = chat.ok && chat.result?.permissions ? chat.result.permissions : OPEN_PERMS;
  const r = await tg.call("setChatPermissions", {chat_id: chatId, permissions: LOCKED_PERMS, use_independent_chat_permissions: true});
  return r.ok ? JSON.stringify(before) : null;
}

async function unlockChat(tg: Telegram, chatId: string, saved: string | null) {
  let perms: Record<string, unknown> = OPEN_PERMS;
  try {
    if (saved) perms = JSON.parse(saved);
  } catch {
    /* keep open */
  }
  await tg.call("setChatPermissions", {chat_id: chatId, permissions: perms, use_independent_chat_permissions: true});
}

/* ---------- start / update / end ---------- */

export async function activeRaid(db: D1Database, chatId: string): Promise<Raid | null> {
  return (await db.prepare("SELECT * FROM raids WHERE chat_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1").bind(chatId).first<Raid>()) ?? null;
}

/** Notes that a message was posted below the raid card. Writes once per card position, however busy the chat is. */
export async function messageBelow(db: D1Database, chatId: string, messageId: number, now = Date.now()): Promise<void> {
  if (!chatId.startsWith("-") || !(messageId > 0)) return;
  await db
    .prepare(
      `INSERT INTO meta (key, value, ts) SELECT 'raid_below:' || r.id, ?1, ?2 FROM raids r WHERE r.status = 'active' AND r.chat_id = ?3 AND r.message_id < ?4
         AND NOT EXISTS (SELECT 1 FROM meta b WHERE b.key = 'raid_below:' || r.id AND CAST(b.value AS INTEGER) > r.message_id)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, ts = excluded.ts`,
    )
    .bind(String(messageId), now, chatId, messageId)
    .run();
}

/** Buy alerts, welcomes and replies of the bot itself also push the raid card up. */
export function watchSends(db: D1Database, tg: Telegram): Telegram {
  tg.onSent = (chatId, id) => messageBelow(db, chatId, id);
  return tg;
}

const cardBody = (r: Raid, now: number) => ({
  chat_id: r.chat_id,
  text: raidText(r, now),
  parse_mode: "HTML",
  link_preview_options: {is_disabled: false, url: r.tweet_url, prefer_small_media: true},
  reply_markup: raidButtons(r),
});

/** Moves the card to the bottom like other raid bots: a new one without a sound, then the old one goes. */
async function moveDown(db: D1Database, tg: Telegram, r: Raid, now: number): Promise<boolean> {
  const sent = await tg.call<{message_id: number}>("sendMessage", {...cardBody(r, now), disable_notification: true});
  const id = sent.ok ? sent.result?.message_id : undefined;
  if (!id) return false; // the old card is still there
  // Cancelled in the meantime? Then the new card must not stay.
  const kept = await db.prepare("UPDATE raids SET message_id = ? WHERE id = ? AND status = 'active' AND message_id = ?").bind(id, r.id, r.message_id).run();
  await tg.call("deleteMessage", {chat_id: r.chat_id, message_id: kept.meta?.changes ? r.message_id : id});
  return true;
}

async function render(tg: Telegram, r: Raid, now: number) {
  if (!r.message_id) return;
  await tg.call("editMessageText", {
    chat_id: r.chat_id,
    message_id: r.message_id,
    text: raidText(r, now),
    parse_mode: "HTML",
    link_preview_options: {is_disabled: false, url: r.tweet_url, prefer_small_media: true},
    reply_markup: r.status === "active" ? raidButtons(r) : {inline_keyboard: [[{text: "🔗 Open post", url: r.tweet_url}]]},
  });
}

export async function startRaid(db: D1Database, tg: Telegram, chatId: string, req: RaidRequest, now = Date.now()): Promise<string | null> {
  if (await activeRaid(db, chatId)) return "A raid is already running here. End it with /endraid first.";
  const first = (await fetchCounts(req.tweetId)) ?? {likes: 0, retweets: 0, replies: 0, bookmarks: 0};
  const ins = await db
    .prepare(
      `INSERT INTO raids (chat_id, tweet_id, tweet_url, t_likes, t_retweets, t_replies, t_bookmarks, likes, retweets, replies, bookmarks, lock, started_at, ends_at, status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
    )
    .bind(chatId, req.tweetId, req.url, req.targets.likes, req.targets.retweets, req.targets.replies, req.targets.bookmarks, first.likes, first.retweets, first.replies, first.bookmarks, 0, now, now + req.minutes * 60_000, now)
    .run();
  const id = Number(ins.meta?.last_row_id);
  let r = (await db.prepare("SELECT * FROM raids WHERE id = ?").bind(id).first<Raid>())!;
  let note = "";
  if (req.lock) {
    const saved = await lockChat(tg, chatId);
    if (saved) {
      await db.prepare("UPDATE raids SET lock = 1, saved_perms = ? WHERE id = ?").bind(saved, id).run();
      r = {...r, lock: 1, saved_perms: saved};
    } else {
      note = "\n\n<i>I couldn't lock the chat: make me admin with “Ban users” (restrict) rights.</i>";
    }
  }
  const sent = await tg.call<{message_id: number}>("sendMessage", {
    chat_id: chatId,
    text: raidText(r, now) + note,
    parse_mode: "HTML",
    link_preview_options: {is_disabled: false, url: req.url, prefer_small_media: true},
    reply_markup: raidButtons(r),
  });
  if (sent.ok && sent.result?.message_id) {
    await db.prepare("UPDATE raids SET message_id = ? WHERE id = ?").bind(sent.result.message_id, id).run();
  } else {
    if (r.lock) await unlockChat(tg, chatId, r.saved_perms);
    await db.prepare("UPDATE raids SET status = 'ended' WHERE id = ?").bind(id).run();
    return "I couldn't post the raid in this chat.";
  }
  return null;
}

async function finish(db: D1Database, tg: Telegram, r: Raid, status: Raid["status"], now: number) {
  await db.prepare("UPDATE raids SET status = ?, updated_at = ? WHERE id = ?").bind(status, now, r.id).run();
  // The card may have moved down since `r` was read.
  r = {...r, message_id: (await db.prepare("SELECT message_id FROM raids WHERE id = ?").bind(r.id).first<{message_id: number | null}>())?.message_id ?? r.message_id};
  const done: Raid = {...r, status, updated_at: now};
  await db.prepare("DELETE FROM meta WHERE key IN (?, ?, ?)").bind(`raid_below:${r.id}`, `raid_moved:${r.id}`, `raid_tick:${r.id}`).run();
  if (r.lock) await unlockChat(tg, r.chat_id, r.saved_perms);
  await render(tg, done, now);
  const msg =
    status === "done"
      ? `🏆 <b>Raid complete!</b> All targets hit in ${mins(now - r.started_at)} min. Thanks, raiders!${r.lock ? "\n🔓 Chat unlocked." : ""}`
      : status === "expired"
        ? `⌛ <b>Raid time is up.</b>${r.lock ? "\n🔓 Chat unlocked." : ""}`
        : `🛑 Raid cancelled.${r.lock ? "\n🔓 Chat unlocked." : ""}`;
  await tg.call("sendMessage", {chat_id: r.chat_id, text: msg, parse_mode: "HTML", reply_to_message_id: r.message_id ?? undefined});
}

/** Ends the raid running here. With `id`, only that one: an old button can't end a newer raid. */
export async function endRaid(db: D1Database, tg: Telegram, chatId: string, now = Date.now(), id?: number): Promise<boolean> {
  const r = await activeRaid(db, chatId);
  if (!r || (id && r.id !== id)) return false;
  await finish(db, tg, r, "ended", now);
  return true;
}

/** Checks every running raid: new counts, finished, or out of time. */
export async function pollRaids(db: D1Database, tg: Telegram, now = Date.now()): Promise<number> {
  const rows = (await db.prepare("SELECT * FROM raids WHERE status = 'active'").all<Raid>()).results ?? [];
  for (const r of rows) {
    const c = await fetchCounts(r.tweet_id);
    const next: Raid = c ? {...r, ...c, updated_at: now} : r;
    if (c) await db.prepare("UPDATE raids SET likes = ?, retweets = ?, replies = ?, bookmarks = ?, updated_at = ? WHERE id = ?").bind(c.likes, c.retweets, c.replies, c.bookmarks, now, r.id).run();
    if (c && isDone(next)) {
      await finish(db, tg, next, "done", now);
    } else if (now >= r.ends_at) {
      await finish(db, tg, next, "expired", now);
    } else if (
      r.message_id &&
      Number((await getMeta(db, `raid_below:${r.id}`))?.value ?? 0) > r.message_id &&
      now - Number((await getMeta(db, `raid_moved:${r.id}`))?.value ?? r.started_at) >= RAID_MOVE_MS &&
      (await moveDown(db, tg, next, now))
    ) {
      await setMeta(db, `raid_moved:${r.id}`, String(now), now);
      await setMeta(db, `raid_tick:${r.id}`, String(now), now);
    } else {
      // Edit the card when counts changed (or once a minute for the time left), never more than every 30 s.
      const last = Number((await getMeta(db, `raid_tick:${r.id}`))?.value ?? 0);
      const changed = !!c && KEYS.some(([k]) => c[k] !== r[k]);
      if ((changed && now - last >= RAID_RENDER_MS) || now - last >= 60_000) {
        await setMeta(db, `raid_tick:${r.id}`, String(now), now);
        await render(tg, next, now);
      }
    }
  }
  return rows.length;
}
