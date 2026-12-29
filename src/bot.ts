// Telegram side: group commands, the private setup chat and the settings buttons.
import type {PublicClient} from "viem";
import {botUsername} from "./botname";
import {isAddress} from "./chain";
import {chatWatches, getMeta, setMeta} from "./db";
import type {Env} from "./env";
import {buttons, caption, esc, money, short, type Alert, type Watch} from "./format";
import {coreUsd, dexName, ensureToken, getToken, markMemeko, memekoCurve, refreshPools, searchMemeko} from "./market";
import {describe, FIELDS, isField, parseValue, SOURCE_LABEL, type FieldKey} from "./settings";
import {checkMessage, getSettings, GUARD_COMMANDS, GUARD_NAMES, guardCommand, guardKeyboard, guardMenuText, guardToggle, isGuardCommand, onJoin, onVerifyTap, senderIsAdmin} from "./guard";
import {onPortalTap, parseVerifyStart, setPortal, startVerify} from "./portal";
import {freeView, leaderboardView, tourView} from "./leaderboard";
import {gameNewsCommand} from "./news";
import {stickersView} from "./stickers";
import {activeRaid, chatRaidDefaults, endRaid, fetchCounts, findPost, hasTime, messageBelow, MAX_MINUTES, offerButtons, offerText, optionsText, parseOptions, parseRaid, startRaid, type RaidOptions, type RaidRequest} from "./raid";
import {answerQuick, mayAnswer, MAX_FILTERS, MAX_REPLY, parseFilter, quickReplies, slug, syncMenu} from "./replies";
import {guideMenu, guidePage} from "./guide";
import type {Telegram} from "./telegram";
import {onTradeMessage, onTradeTap, tradeOn} from "./trade";
import {poolToken, tokenIn} from "./trade/route";
import {visit} from "./trade/nav";
import {clearPending} from "./trade/store";

export interface Deps {
  env: Env;
  db: D1Database;
  tg: Telegram;
  client: PublicClient;
  now?: number;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type Msg = any;

export const MAX_WATCHES = 20;
const SESSION_MS = 30 * 60_000;
const ANON_ADMIN = 1087968824; // @GroupAnonymousBot
const REQ_GROUP = 1;
const REQ_CHANNEL = 2;

type Step = "ca" | "media" | FieldKey;
interface Session {
  chat: string;
  step: Step | null;
  wid?: number;
}

const lc = (s: string) => s.toLowerCase();
const nameOf = (w: Pick<Watch, "token" | "symbol">) => (w.token === "*" ? "all memeko tokens" : `$${esc(w.symbol)}`);

/** "/add@MyBot 0xabc" → {cmd: "add", args: ["0xabc"], rest: "0xabc"}. Commands for other bots are ignored. */
export function parseCommand(text: string, botUsername?: string): {cmd: string; args: string[]; rest: string} | null {
  const m = /^\/([a-zA-Z0-9_]+)(?:@([a-zA-Z0-9_]+))?(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return null;
  if (m[2] && botUsername && lc(m[2]) !== lc(botUsername)) return null;
  const rest = (m[3] ?? "").trim();
  return {cmd: lc(m[1]), args: rest.split(/\s+/).filter(Boolean), rest};
}

/** "$15", "15", "1,000" → 15 / 1000. Null if not a sane amount. */
export function parseUsd(s: string): number | null {
  const v = Number(s.trim().replace(/^\$/, "").replace(/,/g, ""));
  return Number.isFinite(v) && v >= 0 && v <= 10_000_000 ? v : null;
}

/** Group ids are negative; deep links can carry "-" so "-100123" stays as is. */
export const deepLink = (bot: string, kind: "g" | "s", chatId: string) => `https://t.me/${bot}?start=${kind}${chatId}`;
export function parseStart(arg: string | undefined): {kind: "g" | "s"; chat: string} | null {
  const m = /^([gs])(-?\d{1,20})$/.exec(arg ?? "");
  return m ? {kind: m[1] as "g" | "s", chat: m[2]} : null;
}

async function isAdmin(d: Deps, chatId: string, userId: number | undefined): Promise<boolean> {
  if (!userId) return false;
  if (String(userId) === chatId) return true; // private chat with the bot
  const r = await d.tg.call<{status: string}>("getChatMember", {chat_id: chatId, user_id: userId});
  return r.ok && (r.result?.status === "creator" || r.result?.status === "administrator");
}

async function getSession(d: Deps, userId: number): Promise<Session | null> {
  const row = await getMeta(d.db, `sess:${userId}`);
  if (!row || (d.now ?? Date.now()) - row.ts > SESSION_MS) return null;
  return JSON.parse(row.value) as Session;
}
async function setSession(d: Deps, userId: number, s: Session) {
  // Group setup asks for something now, so trading stops waiting for an answer.
  await clearPending(d.db, userId);
  await setMeta(d.db, `sess:${userId}`, JSON.stringify(s), d.now ?? Date.now());
}

async function chatTitle(d: Deps, chatId: string): Promise<string> {
  const row = await d.db.prepare("SELECT title FROM chats WHERE chat_id = ?").bind(chatId).first<{title: string}>();
  return row?.title || chatId;
}

async function chatType(d: Deps, chatId: string): Promise<string> {
  const row = await d.db.prepare("SELECT type FROM chats WHERE chat_id = ?").bind(chatId).first<{type: string}>();
  return row?.type ?? "";
}

async function saveChat(d: Deps, chat: {id: number | string; title?: string; type?: string}) {
  await d.db
    .prepare(
      "INSERT INTO chats (chat_id, title, type, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(chat_id) DO UPDATE SET title = excluded.title, type = excluded.type, updated_at = excluded.updated_at",
    )
    .bind(String(chat.id), String(chat.title ?? "").slice(0, 80), String(chat.type ?? ""), d.now ?? Date.now())
    .run();
}

const getWatch = (d: Deps, id: number) => d.db.prepare("SELECT * FROM watches WHERE id = ?").bind(id).first<Watch>();

/** Saves one setting. `col` always comes from FIELDS (never from the user). */
async function saveField(d: Deps, ids: number[], key: FieldKey, value: string | number) {
  const col = FIELDS[key].col;
  for (const id of ids) await d.db.prepare(`UPDATE watches SET ${col} = ? WHERE id = ?`).bind(value, id).run();
}

/* ---------- adding a token ---------- */

export type Resolved = {ok: true; token: string; symbol: string; memeko: boolean} | {ok: false; message: string};

/** Works out which token the person means: a CA, $TICKER (memeko) or "all". */
export async function resolveToken(d: Deps, input: string): Promise<Resolved> {
  const s = input.trim();
  if (/^(all|\*)$/i.test(s)) return {ok: true, token: "*", symbol: "ALL MEMEKO", memeko: true};
  const ref = tokenIn(s);
  if (ref) {
    const address = ref.pool ? await poolToken(d.client, ref.address) : ref.address;
    const t = await ensureToken(d.db, d.client, address, d.now);
    if (!t) return {ok: false, message: "That isn't a token on Core. Send the token address (CA), like <code>0x9bef…e7fe</code>."};
    const curve = await memekoCurve(d.env, d.client, address).catch(() => null);
    if (curve) await markMemeko(d.db, curve);
    return {ok: true, token: address, symbol: t.symbol || short(address), memeko: !!curve};
  }
  const sym = s.replace(/^\$/, "");
  if (!/^[A-Za-z0-9_.-]{1,24}$/.test(sym)) return {ok: false, message: "Send the token address (CA), like <code>0x9bef…e7fe</code>, or a memeko ticker like <code>$ROADSTER</code>."};
  const hits = await searchMemeko(d.db, sym);
  if (hits.length === 0) return {ok: false, message: `No memeko token called $${esc(sym)}. For other Core tokens, send the CA.`};
  if (hits.length > 1) {
    const list = hits.slice(0, 8).map((t) => `• ${esc(t.name)}: <code>${t.address}</code>`).join("\n");
    return {ok: false, message: `More than one memeko token is called $${esc(sym)}. Send the CA of the one you want:\n${list}`};
  }
  return resolveToken(d, hits[0].address);
}

/** Adds the token to the chat. Returns the watch, or an error message. */
export async function addWatch(d: Deps, chatId: string, input: string): Promise<{watch: Watch; pools: number; memeko: boolean} | {error: string}> {
  const r = await resolveToken(d, input);
  if (!r.ok) return {error: r.message};
  const have = await chatWatches(d.db, chatId);
  if (!have.some((w) => w.token === r.token) && have.length >= MAX_WATCHES) return {error: `This chat already follows ${MAX_WATCHES} tokens. Remove one first.`};
  await d.db
    .prepare("INSERT INTO watches (chat_id, token, symbol, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(chat_id, token) DO UPDATE SET symbol = excluded.symbol, paused = 0")
    .bind(chatId, r.token, r.symbol, d.now ?? Date.now())
    .run();
  const watch = (await d.db.prepare("SELECT * FROM watches WHERE chat_id = ? AND token = ?").bind(chatId, r.token).first<Watch>())!;
  const pools = r.token === "*" ? 0 : await refreshPools(d.db, d.client, r.token, d.now).catch(() => 0);
  return {watch, pools, memeko: r.memeko};
}

export function addedText(watch: Watch, pools: number, memeko: boolean): string {
  if (watch.token === "*") return "🟢 <b>All memeko tokens</b> | Now tracking every launch\n\nBonding-curve buys and ArcherSwap buys after graduation.";
  const where = [memeko ? "memeko bonding curve" : "", pools ? `${pools} DEX pool${pools === 1 ? "" : "s"}` : ""].filter(Boolean).join(" + ");
  const note = pools === 0 && !memeko ? "\n\nNo pools found yet. I'll keep looking every few hours." : "";
  return `🟢 <b>$${esc(watch.symbol)}</b> | Now tracking all pairs\n${where ? `(${where})` : ""}${note}`;
}

/* ---------- a sample alert (/test) ---------- */

export function sampleAlert(w: Watch, site: string): Alert {
  const token = w.token === "*" ? "0x9bef3427e345dede701f75d3255e8e329df7e7fe" : w.token;
  const usd = Math.max(w.whale_usd > 0 ? w.whale_usd : 1000, w.min_usd, 50);
  return {
    symbol: w.token === "*" ? "ROADSTER" : w.symbol,
    name: "",
    token,
    isBuy: true,
    usd,
    quoteAmount: usd / 0.0077,
    quoteSymbol: "CORE",
    tokenAmount: 1_234_567,
    trader: "0x1234567890abcdef1234567890abcdef12345678",
    tx: `0x${"0".repeat(64)}`,
    priceUsd: 0.0000412,
    mcapUsd: 41_200,
    holders: 128,
    source: "curve",
    progress: 42.5,
    dex: "",
    memeko: true,
    pool: token,
    site,
  };
}

async function sendTest(d: Deps, chatId: string, w: Watch) {
  const a = sampleAlert(w, d.env.MEMEKO_SITE);
  const px = await coreUsd(d.db, d.client).catch(() => null);
  if (px) a.quoteAmount = a.usd! / px;
  // A token that isn't from memeko (or already graduated) shows its exchange, like its real alerts.
  const tok = w.token === "*" ? null : await getToken(d.db, w.token);
  if (tok && (!tok.memeko || tok.graduated)) {
    const pool = await d.db.prepare("SELECT address, dex FROM pools WHERE ok = 1 AND (token0 = ? OR token1 = ?) LIMIT 1").bind(w.token, w.token).first<{address: string; dex: string}>();
    if (pool) Object.assign(a, {source: "dex", progress: null, dex: dexName(pool.dex), pool: pool.address, memeko: !!tok.memeko});
  }
  await d.tg.sendAlert(chatId, `🧪 <i>Test alert (not a real buy)</i>\n\n${caption(a, w)}`, buttons(a, w), {type: w.media_type, id: w.media_id});
}

/* ---------- settings menu (private chat) ---------- */

const mark = (v: number) => (v ? "✅" : "❌");
const usdBtn = (v: number) => (v > 0 ? money(v) : "Off");

export function settingsKeyboard(w: Watch) {
  const b = (text: string, act: string) => ({text, callback_data: `w:${w.id}:${act}`});
  return {
    inline_keyboard: [
      [b(`${w.media_id ? "✅" : "❌"} Gif / Media`, "media"), b(`Min Buy ${usdBtn(w.min_usd)}`, "minbuy")],
      [b(`${w.emoji} Emoji`, "emoji"), b(`Step ${money(w.step_usd)}`, "step")],
      [b(`🐋 Whale ${usdBtn(w.whale_usd)}`, "whale"), b(`${mark(w.sells)} Sell Alerts`, "sells")],
      [b(`Min MCap ${usdBtn(w.min_mcap)}`, "minmcap"), b(`Max MCap ${usdBtn(w.max_mcap)}`, "maxmcap")],
      [b(`${mark(w.show_price)} Show Price`, "price"), b(`${mark(w.show_mcap)} Show MCap`, "mcap")],
      [b(`${mark(w.show_holders)} Show Holders`, "holders"), b(`${mark(w.ignore_mev)} Ignore MEVs`, "mev")],
      [b(`🔀 ${SOURCE_LABEL[w.source] ?? "Curve + DEX"}`, "source"), b("🔗 Add Buttons", "buttons")],
      [b("🧪 Test Alert", "test"), b(w.paused ? "▶️ Resume" : "⏸ Pause", "pause")],
      [b("🗑 Remove Token", "del")],
      [{text: "➕ Add Another Token", callback_data: `c:add:${w.chat_id}`}],
      [{text: "⬅️ Back", callback_data: `c:list:${w.chat_id}`}],
    ],
  };
}

export function settingsText(w: Watch, title: string): string {
  return [
    `⚙️ <b>Settings for ${w.token === "*" ? "All memeko tokens" : `$${esc(w.symbol)}`}</b>`,
    `Chat: ${esc(title)}`,
    ...(w.token === "*" ? [] : [`CA: <code>${w.token}</code>`]),
    "",
    ...describe(w).map((l) => `— ${l}`),
  ].join("\n");
}

const back = (data: string) => ({text: "⬅️ Back", callback_data: data});
/** In a private chat, pages that also exist in groups get a Back button to where the person came from. */
const withBack = <T extends {inline_keyboard: any[][]}>(d: Deps, chat: string, markup: T) => (chat.startsWith("-") ? markup : {inline_keyboard: [...markup.inline_keyboard, [back(tradeOn(d.env) ? "t:re" : "c:home")]]});

async function listView(d: Deps, chatId: string) {
  const ws = await chatWatches(d.db, chatId);
  const title = await chatTitle(d, chatId);
  const rows = ws.map((w) => [{text: `${w.paused ? "⏸" : "🟢"} ${w.token === "*" ? "All memeko tokens" : `$${w.symbol}`}`, callback_data: `w:${w.id}:open`}]);
  rows.push([{text: "➕ Add Token", callback_data: `c:add:${chatId}`}]);
  if ((await chatType(d, chatId)) !== "channel") rows.push([{text: "🛡 Group protection", callback_data: `gs:${chatId}`}]);
  rows.push([back("c:home")]);
  const text = ws.length ? `📋 <b>Tokens in ${esc(title)}</b>\nTap one to change its settings.` : `No tokens in ${esc(title)} yet.`;
  return {text, markup: {inline_keyboard: rows}};
}

const MEDIA_PROMPT = "🎞 Send the GIF, video or photo to show on every buy alert.\nSend <code>off</code> to remove it.";
const CA_PROMPT = (title: string) =>
  `⚙️ Send the token address to track on <b>Core</b> for <b>${esc(title)}</b>.\n\nmemeko.fun tokens: you can also send the ticker, like <code>$ROADSTER</code>, or <code>all</code> for every memeko launch.`;

/** Toggles: one tap flips them. */
const TOGGLES: Partial<Record<FieldKey, true>> = {sells: true, price: true, mcap: true, holders: true, mev: true};
const NEXT_SOURCE: Record<string, string> = {all: "curve", curve: "dex", dex: "all"};

/* ---------- group commands ---------- */

/** Command → setting. /minbuy, /whale, /emoji ... and a few short names people expect. */
const COMMAND_FIELD: Record<string, FieldKey> = {
  minbuy: "minbuy",
  min: "minbuy",
  step: "step",
  whale: "whale",
  minmcap: "minmcap",
  maxmcap: "maxmcap",
  emoji: "emoji",
  sells: "sells",
  price: "price",
  mcap: "mcap",
  holders: "holders",
  mev: "mev",
  source: "source",
  buttons: "buttons",
};

/** The Telegram menu: everyday commands only. The other settings are buttons in /settings and still work when typed. */
export const GROUP_COMMANDS = [
  {command: "add", description: "Watch a token (CA or $TICKER)"},
  {command: "remove", description: "Stop a token"},
  {command: "list", description: "Tokens in this chat"},
  {command: "minbuy", description: "Min buy in $"},
  {command: "media", description: "Reply to a gif, video or photo"},
  {command: "emoji", description: "Buy emoji"},
  {command: "sells", description: "Sell alerts on or off"},
  {command: "raid", description: "Start a raid on an X post"},
  {command: "endraid", description: "Cancel the raid"},
  {command: "leaderboard", description: "Top drivers in the Roadster game"},
  {command: "stickers", description: "Roadster sticker packs"},
  {command: "filter", description: "Add a reply, like /website"},
  {command: "filters", description: "All replies here"},
  ...GUARD_COMMANDS,
  {command: "pause", description: "Pause alerts"},
  {command: "resume", description: "Resume alerts"},
  {command: "test", description: "Send a test alert"},
  {command: "settings", description: "All settings"},
  {command: "help", description: "How it works"},
];

/** Commands of the bot itself: a quick reply can't take these names. */
export const RESERVED: ReadonlySet<string> = new Set(["add", "start", "settings", "list", "remove", "help", "media", "pause", "resume", "test", "filter", "filters", "stopfilter", "leaderboard", "gamenews", "stickers", "raid", "endraid", "stopraid", "cancelraid", "autoraid", "raidset", "portal", ...GUARD_NAMES, ...Object.keys(COMMAND_FIELD)]);

/**
 * Which tokens a group command is for. The last word can name one ($ROADSTER, the CA or "all");
 * otherwise it's every token in the chat. Returns the watches and the text left over.
 */
export function pickTargets(ws: Watch[], words: string[]): {targets: Watch[]; words: string[]} {
  const last = words.at(-1);
  if (last && words.length > 0) {
    const a = lc(last.replace(/^\$/, ""));
    const hit = ws.filter((w) => w.token === a || (w.symbol && lc(w.symbol) === a) || (a === "all" && w.token === "*"));
    // "all" alone after /source means the setting value, not the token.
    if (hit.length === 1 && (words.length > 1 || last.startsWith("$") || isAddress(last))) return {targets: hit, words: words.slice(0, -1)};
  }
  return {targets: ws, words};
}

/** Short welcome for the private chat. */
export function welcomeText(): string {
  return [
    "🏎️ <b>Roadster Buy Bot</b>",
    "Buy alerts for every token on Core.",
    "",
    "🟢 memeko.fun tokens, before and after graduation",
    "🔄 ArcherSwap · ShadowSwap · IceCreamSwap · SushiSwap and more",
    "",
    "<b>Get started</b>",
    "1️⃣ Add me to your group or channel",
    "2️⃣ Tap <b>Select a group</b> or <b>Select a channel</b> below",
    "3️⃣ Send the token address (CA)",
  ].join("\n");
}

export function welcomeButtons(bot: string, trading = false) {
  const rows: {text: string; url?: string; callback_data?: string}[][] = [];
  if (bot) {
    rows.push([
      {text: "➕ Add to Group", url: `https://t.me/${bot}?startgroup=true`},
      {text: "📢 Add to Channel", url: `https://t.me/${bot}?startchannel=true&admin=post_messages`},
    ]);
  }
  rows.push([{text: "📖 How to use (guide)", callback_data: "h:menu"}]);
  if (trading) rows.push([back("t:back"), {text: "🏠 Trading menu", callback_data: "t:menu"}]);
  return {inline_keyboard: rows};
}

/** Every command, grouped. */
export function helpText(): string {
  return [
    "📖 <b>Commands</b> (group admins)",
    "",
    "<b>Setup</b>",
    "/add: add a token",
    "/remove $TICKER: stop a token",
    "/list: tokens in this chat",
    "/settings: show the settings",
    "",
    "<b>Filters</b>",
    "/minbuy 15: smallest buy to post",
    "/whale 1000: whale header from this size",
    "/minmcap 10k: only above this market cap",
    "/maxmcap 1m: only below this market cap",
    "/source all, curve or dex",
    "/sells on or off",
    "/mev on or off: skip MEV bots",
    "",
    "<b>Look</b>",
    "/emoji 🔥",
    "/step 20: dollars per emoji",
    "/media: reply to a GIF, video or photo",
    "/price, /mcap, /holders on or off",
    "/buttons Website - https://…",
    "",
    "<b>Raids</b>",
    "/raid link 50 30 20: likes, reposts, replies",
    "Add <code>10</code> more for bookmarks, <code>20m</code> or <code>1h</code> for time, <code>lock</code> to lock the chat",
    "/endraid: cancel the raid",
    "Post any X link and I offer a raid (/autoraid on or off)",
    "/raidset 50 30 20 10 30m: default targets here",
    "",
    "<b>Protection</b>",
    "/protect: turn on the recommended set · /protection: what's on",
    "/verify on: new members tap an emoji or get removed",
    "/portal @channel: verify channel for a private group",
    "/antilink · /antiscam · /antiforward on or off",
    "/allowlink site.com · /block word · /flood 6 · /cleanservice on",
    "",
    "<b>Moderation</b> (reply to a message)",
    "/warn · /mute 1h · /kick · /ban · /purge · /unmute · /unban",
    "/warns · /resetwarns · /warnlimit 3 · /warnaction mute, kick or ban",
    "",
    "<b>Welcome, rules, posts</b>",
    "/setwelcome Hi {mention}! · /welcomebuttons Website - https://…",
    "/setrules … · /rules · /schedule 6h text · /schedules",
    "/setlog -100…: admin log channel · /id",
    "",
    "<b>Roadster game</b> (anyone can ask)",
    "/leaderboard: top drivers · /leaderboard tournament · /leaderboard name",
    "/stickers: the Roadster sticker packs",
    "/gamenews on or off (admins): new chapters, records, tournaments and winners posted here",
    "",
    "<b>Replies</b> (anyone can ask)",
    "/ca · /buy · /chart: your token",
    "/filter website https://…: add your own",
    "/filters: see them all · /stopfilter website: remove",
    "",
    "<b>Other</b>",
    "/pause · /resume · /test",
    "",
    "💡 Several tokens in the chat? Put the ticker last: <code>/minbuy 50 $ROADSTER</code>",
  ].join("\n");
}

const pickKeyboard = {
  keyboard: [
    [{text: "➕ Select a group", request_chat: {request_id: REQ_GROUP, chat_is_channel: false, bot_is_member: true}}],
    [{text: "📢 Select a channel", request_chat: {request_id: REQ_CHANNEL, chat_is_channel: true, bot_is_member: true}}],
  ],
  resize_keyboard: true,
  one_time_keyboard: true,
};

/* ---------- update handling ---------- */

export async function handleUpdate(d: Deps, u: any): Promise<void> {
  if (u.callback_query) return onCallback(d, u.callback_query);
  if (u.my_chat_member) return onMembership(d, u.my_chat_member);
  // Edited messages are only checked for spam, so nobody can slip a link in later.
  const em: Msg = u.edited_message;
  if (em?.chat) {
    if (em.chat.type === "group" || em.chat.type === "supergroup") await guardGroup(d, em, null, true);
    return;
  }
  const m: Msg = u.message ?? u.channel_post;
  if (!m?.chat) return;
  if (m.chat.type === "private") return onPrivate(d, m);
  // A running raid stays at the bottom: note that something is below it now.
  await messageBelow(d.db, String(m.chat.id), m.message_id, d.now).catch(() => undefined);
  return onGroup(d, m);
}

async function onMembership(d: Deps, cm: any) {
  const status = cm.new_chat_member?.status;
  const chatId = String(cm.chat.id);
  if (status === "left" || status === "kicked") {
    await d.db.prepare("DELETE FROM watches WHERE chat_id = ?").bind(chatId).run();
    return;
  }
  if (status === "member" || status === "administrator") await saveChat(d, cm.chat);
  // Groups: the bot only needs to be a member to post. Say what to do next, once.
  const group = cm.chat?.type === "group" || cm.chat?.type === "supergroup";
  const before = cm.old_chat_member?.status;
  if (group && (status === "member" || status === "administrator") && before !== "member" && before !== "administrator") {
    await d.tg.send(chatId, "👋 Thanks for adding me! An admin can send /add to choose the token for buy alerts.\nMake me admin (Delete messages, Ban users) and I can also protect the group: send /protect. I'll offer a raid when someone posts an X link too.\nSend /help for the guide.");
  }
}

const MEDIA_OF = (m: Msg): [string, string] | null =>
  m?.animation ? ["animation", m.animation.file_id] : m?.video ? ["video", m.video.file_id] : m?.photo?.length ? ["photo", m.photo[m.photo.length - 1].file_id] : null;

const RAID_ASK_MS = 10 * 60_000;

/**
 * /raid without a link: ask for it as a reply. Telegram always shows the bot replies to its own
 * messages, even when the bot isn't admin, so this works in every group.
 */
async function askRaidLink(d: Deps, chatId: string, replyTo: number, args: string[]) {
  const r = await d.tg.send(chatId, "⚔️ Reply to this message with the X post link.\nYou can add targets after it: <code>link 50 30 20</code> (likes, reposts, replies).", {
    reply_to_message_id: replyTo,
    reply_markup: {force_reply: true, selective: true, input_field_placeholder: "Paste the X post link"},
  });
  const id = (r.result as {message_id?: number} | undefined)?.message_id;
  if (r.ok && id) await setMeta(d.db, `raidask:${chatId}:${id}`, args.join(" "), d.now ?? Date.now());
}

async function answerRaidAsk(d: Deps, m: Msg, chatId: string, text: string, bot: string): Promise<boolean> {
  const to = m.reply_to_message;
  if (!to?.message_id || !to.from?.is_bot || (bot && lc(to.from.username ?? "") !== lc(bot))) return false;
  const key = `raidask:${chatId}:${to.message_id}`;
  const ask = await getMeta(d.db, key);
  const now = d.now ?? Date.now();
  if (!ask || now - ask.ts > RAID_ASK_MS) return false;
  if (!findPost(text)) {
    await d.tg.send(chatId, "That's not an X post link. Reply again with a link like <code>https://x.com/name/status/123…</code>", {reply_to_message_id: m.message_id});
    return true;
  }
  const fromAdmin = m.sender_chat?.id === m.chat.id || m.from?.id === ANON_ADMIN || (await isAdmin(d, chatId, m.from?.id));
  if (!fromAdmin) {
    await d.tg.send(chatId, "Only admins can start a raid.", {reply_to_message_id: m.message_id});
    return true;
  }
  await d.db.prepare("DELETE FROM meta WHERE key = ?").bind(key).run();
  const words = [...text.split(/\s+/).filter(Boolean), ...ask.value.split(/\s+/).filter(Boolean)];
  const req = parseRaid(words, await chatRaidDefaults(d.db, chatId));
  if ("error" in req) {
    await d.tg.send(chatId, req.error);
    return true;
  }
  await beginRaid(d, chatId, req, hasTime(words), [m.message_id, to.message_id]);
  return true;
}

const raidReqKey = (chatId: string, tweetId: string) => `raidreq:${chatId}:${tweetId}`;
type RaidDraft = {o: RaidOptions; url: string; gone: number[]};

/** Removes the messages the raid card replaces. Needs the "Delete messages" right; without it they just stay. */
async function removeMessages(d: Deps, chatId: string, ids: (number | undefined)[]) {
  for (const id of new Set(ids)) if (id) await d.tg.call("deleteMessage", {chat_id: chatId, message_id: id});
}

/** An admin asked for a raid. With a time it starts now; without one they first pick how long. `gone`: messages to remove at the start. */
async function beginRaid(d: Deps, chatId: string, req: RaidRequest, timed: boolean, gone: number[]) {
  const now = d.now ?? Date.now();
  if (timed || (await activeRaid(d.db, chatId))) {
    const err = await startRaid(d.db, d.tg, chatId, req, now);
    if (err) await d.tg.send(chatId, err);
    else await removeMessages(d, chatId, gone);
    return;
  }
  const o: RaidOptions = {targets: req.targets, minutes: req.minutes, lock: req.lock};
  await setMeta(d.db, raidReqKey(chatId, req.tweetId), JSON.stringify({o, url: req.url, gone} satisfies RaidDraft), now);
  await d.tg.send(chatId, offerText(await fetchCounts(req.tweetId), o), {reply_markup: offerButtons(req.tweetId, o.minutes)});
}

async function raidDraft(d: Deps, chatId: string, tweetId: string): Promise<RaidDraft | null> {
  const row = await getMeta(d.db, raidReqKey(chatId, tweetId));
  try {
    return row && (d.now ?? Date.now()) - row.ts < 24 * 3600_000 ? (JSON.parse(row.value) as RaidDraft) : null;
  } catch {
    return null;
  }
}

/** Someone posted an X link: show the post's numbers and Start Raid buttons (admins tap). */
async function offerRaid(d: Deps, m: Msg, chatId: string, text: string) {
  const post = findPost(text);
  if (!post) return;
  if ((await getMeta(d.db, `autoraid:${chatId}`))?.value === "0") return;
  if (await activeRaid(d.db, chatId)) return;
  // Once per post per chat every 10 minutes, so links don't flood the chat.
  const now = d.now ?? Date.now();
  const key = `offer:${chatId}:${post.tweetId}`;
  const seen = await getMeta(d.db, key);
  if (seen && now - seen.ts < 10 * 60_000) return;
  await setMeta(d.db, key, "1", now);
  const counts = await fetchCounts(post.tweetId);
  const o = await chatRaidDefaults(d.db, chatId);
  await setMeta(d.db, raidReqKey(chatId, post.tweetId), JSON.stringify({o, url: post.url, gone: [m.message_id]} satisfies RaidDraft), now);
  await d.tg.send(chatId, offerText(counts, o), {reply_to_message_id: m.message_id, reply_markup: offerButtons(post.tweetId, o.minutes)});
}

/** The admin rights protection needs that the bot doesn't have. Empty when all is fine. */
async function missingRights(d: Deps, chatId: string): Promise<string> {
  const me = Number(d.env.TELEGRAM_BOT_TOKEN.split(":")[0]);
  const r = await d.tg.call<{status: string; can_delete_messages?: boolean; can_restrict_members?: boolean}>("getChatMember", {chat_id: chatId, user_id: me});
  if (!r.ok) return "";
  const a = r.result?.status === "administrator" ? r.result : undefined;
  return [a?.can_delete_messages ? "" : "Delete messages", a?.can_restrict_members ? "" : "Ban users"].filter(Boolean).join(", ");
}

/**
 * Group tools for one message. Returns true when the message is done with
 * (removed as spam, a join, or a protection command).
 */
async function guardGroup(d: Deps, m: Msg, c: {cmd: string; args: string[]; rest: string} | null, edited = false): Promise<boolean> {
  const chatId = String(m.chat.id);
  const g = {db: d.db, tg: d.tg, now: d.now};
  const s = await getSettings(d.db, chatId, d.now);
  if (m.new_chat_members?.length) {
    await onJoin(g, m, s);
    return true;
  }
  if (m.left_chat_member) {
    if (s.cleanService) await d.tg.call("deleteMessage", {chat_id: chatId, message_id: m.message_id});
    return true;
  }
  const checks = s.antilink || s.antiforward || s.antiscam || s.blocklist.length > 0 || s.flood > 0;
  let admin: boolean | null = null;
  const adminNow = async () => (admin ??= await senderIsAdmin(g, m));
  if (checks && !(await adminNow()) && (await checkMessage(g, m, s, edited))) return true;
  if (edited) return true;
  if (c && isGuardCommand(c.cmd)) {
    await saveChat(d, m.chat);
    // Asked from Telegram each time: a command needs a sure yes.
    const ok = m.sender_chat?.id === m.chat.id || m.from?.id === ANON_ADMIN || (await isAdmin(d, chatId, m.from?.id));
    const done = await guardCommand(g, m, c.cmd, c.args, c.rest, ok);
    if (ok && (c.cmd === "protect" || (c.cmd === "verify" && /^on$/i.test(c.args[0] ?? "")))) {
      const missing = await missingRights(d, chatId);
      if (missing) await d.tg.send(chatId, `⚠️ This won't work yet. Make me admin and turn on: <b>${missing}</b>.`);
    }
    return done;
  }
  return false;
}

async function onGroup(d: Deps, m: Msg) {
  const text: string = m.text ?? m.caption ?? "";
  const bot = await botUsername(d);
  const c = parseCommand(text, bot);
  const chatId = String(m.chat.id);
  const replies = {db: d.db, tg: d.tg, site: d.env.MEMEKO_SITE, now: d.now};
  // Protection first (join check, anti-spam, moderation). An error here never stops the rest.
  if (m.chat.type !== "channel") {
    try {
      if (await guardGroup(d, m, c)) return;
    } catch (e) {
      console.log("guard error", String((e as Error)?.message ?? e));
    }
  } else if (c && isGuardCommand(c.cmd)) {
    if (c.cmd === "id") await d.tg.send(chatId, `Chat id: <code>${chatId}</code>`);
    return;
  }
  const board = !c && m.chat.type !== "channel" && /^leaderboard$/i.test(text.trim());
  if (board || c?.cmd === "leaderboard") {
    const now = d.now ?? Date.now();
    const arg = c?.args[0];
    if (!(await mayAnswer(d.db, chatId, `leaderboard ${(arg ?? "").toLowerCase()}`, now))) return;
    const v = await leaderboardView(d.db, arg, now);
    await d.tg.send(chatId, v.text, {reply_markup: v.markup, reply_to_message_id: m.message_id});
    return;
  }
  if (c?.cmd === "stickers") {
    if (!(await mayAnswer(d.db, chatId, "stickers", d.now ?? Date.now()))) return;
    const v = await stickersView(d.db);
    await d.tg.send(chatId, v.text, {reply_markup: v.markup, reply_to_message_id: m.message_id});
    return;
  }
  if (!c || !RESERVED.has(c.cmd)) {
    // Quick replies: "/website", or just "Website" as the whole message. Channels only answer commands.
    const word = c ? c.cmd : m.chat.type === "channel" || text.startsWith("/") || text.length > 32 ? "" : text;
    if (word && (await answerQuick(replies, chatId, m.message_id, word, RESERVED))) return;
    if (c) return;
    // A reply to the bot's "send the X link" question starts the raid straight away.
    if (await answerRaidAsk(d, m, chatId, text, bot)) return;
    return offerRaid(d, m, chatId, text);
  }
  await saveChat(d, m.chat);
  const say = (t: string, extra: Record<string, unknown> = {}) => d.tg.send(chatId, t, extra);
  if (c.cmd === "list") {
    const ws = await chatWatches(d.db, chatId);
    const lines = ws.map((w) => `${w.paused ? "⏸" : "🟢"} ${w.token === "*" ? "All memeko tokens" : `$${esc(w.symbol)} <code>${w.token}</code>`}`);
    await say(ws.length ? `📋 <b>Buy alerts here</b>\n${lines.join("\n")}` : "No tokens yet. An admin can send /add.");
    return;
  }
  if (c.cmd === "help") {
    const g = guideMenu();
    await say(g.text, {reply_markup: g.markup});
    return;
  }
  if (c.cmd === "filters") {
    const all = await quickReplies(replies, chatId, RESERVED);
    const lines = all.map((r) => `/${r.name}: ${esc(r.about)}`);
    await say(all.length ? `💬 <b>Replies here</b>\nSend the command, or just the word.\n\n${lines.join("\n")}` : "No replies yet. An admin can add one:\n<code>/filter website https://yoursite.com</code>");
    return;
  }
  // Everything else changes settings: admins only. In channels only admins can post.
  const fromAdmin = m.chat.type === "channel" || m.sender_chat?.id === m.chat.id || m.from?.id === ANON_ADMIN || (await isAdmin(d, chatId, m.from?.id));
  if (!fromAdmin) {
    await say("Only admins can set up the buy bot.", {reply_to_message_id: m.message_id});
    return;
  }
  if (c.cmd === "add" || c.cmd === "start") {
    if (c.args[0] && c.cmd === "add") {
      const r = await addWatch(d, chatId, c.args[0]);
      if ("error" in r) return void (await say(r.error));
      await say(addedText(r.watch, r.pools, r.memeko), {reply_markup: {inline_keyboard: [[{text: "⚙️ Settings", url: deepLink(bot, "s", chatId)}]]}});
      return;
    }
    await say("🛠 Tap below to add your token for the buy bot.", {reply_markup: {inline_keyboard: [[{text: "➡️ Add Token", url: deepLink(bot, "g", chatId)}]]}});
    return;
  }
  if (c.cmd === "gamenews") return void (await say(await gameNewsCommand(d.db, chatId, c.args[0], d.now)));
  if (c.cmd === "autoraid") {
    const v = (c.args[0] ?? "").toLowerCase();
    if (v !== "on" && v !== "off") return void (await say("Send <code>/autoraid on</code> or <code>/autoraid off</code>: offer a raid when someone posts an X link."));
    await setMeta(d.db, `autoraid:${chatId}`, v === "on" ? "1" : "0");
    await say(v === "on" ? "✅ I'll offer a raid when an X link is posted here." : "Raid offers on X links are off. /raid still works.");
    return;
  }
  if (c.cmd === "raidset") {
    if (!c.args.length) return void (await say(`Raid targets here: ${optionsText(await chatRaidDefaults(d.db, chatId))}\nChange with <code>/raidset 50 30 20 10 30m lock</code> (likes, reposts, replies, bookmarks, time, lock).`));
    const o = parseOptions(c.args);
    if ("error" in o) return void (await say(o.error));
    await setMeta(d.db, `raiddef:${chatId}`, JSON.stringify(o));
    await say(`✅ Raid targets here: ${optionsText(o)}`);
    return;
  }
  if (c.cmd === "raid") {
    let args = c.args;
    const gone = [m.message_id];
    // /raid sent as a reply to a message with an X link uses that link.
    if (!args.some((a) => findPost(a))) {
      const p = findPost(m.reply_to_message?.text ?? m.reply_to_message?.caption ?? "");
      if (p) {
        args = [p.url, ...args];
        gone.push(m.reply_to_message!.message_id);
      }
    }
    if (!args.some((a) => findPost(a))) return askRaidLink(d, chatId, m.message_id, args);
    const req = parseRaid(args, await chatRaidDefaults(d.db, chatId));
    if ("error" in req) return void (await say(req.error));
    return beginRaid(d, chatId, req, hasTime(args), gone);
  }
  if (c.cmd === "endraid" || c.cmd === "stopraid" || c.cmd === "cancelraid") {
    if (!(await endRaid(d.db, d.tg, chatId, d.now ?? Date.now()))) await say("No raid is running here.");
    return;
  }
  if (c.cmd === "portal") {
    if (m.chat.type === "channel") return void (await say("Send this in your private group instead: <code>/portal @thischannel</code>"));
    await say(await setPortal({db: d.db, tg: d.tg, now: d.now}, m.chat, m.from?.id === ANON_ADMIN ? undefined : m.from?.id, c.args[0], bot, (channel) => isAdmin(d, channel, m.from?.id)));
    return;
  }
  if (c.cmd === "filter") {
    // Several can be sent in one message, each line starting with /filter.
    const parts = c.rest.split(/\n\s*\/filter(?:@\w+)?(?=\s|$)/i);
    const have = new Set(((await d.db.prepare("SELECT keyword FROM filters WHERE chat_id = ?").bind(chatId).all<{keyword: string}>()).results ?? []).map((x) => x.keyword));
    const saved: string[] = [];
    const problems = new Set<string>();
    for (const part of parts) {
      const f = parseFilter(part);
      // "/filter faq" as a reply to a message saves that message's text.
      const reply = f?.text || (parts.length === 1 ? String(m.reply_to_message?.text ?? m.reply_to_message?.caption ?? "").trim() : "");
      if (!f || !reply) problems.add("Send the name, then the reply:\n<code>/filter website https://yoursite.com</code>\nThen anyone can send /website. Names use letters, numbers and _.");
      else if (RESERVED.has(f.name)) problems.add(f.name === "rules" ? "Rules have their own command: <code>/setrules Be kind. No spam.</code>" : `/${f.name} is already one of my commands. Pick another name.`);
      else if (reply.length > MAX_REPLY) problems.add(`/${f.name} is too long. Keep the reply under ${MAX_REPLY} characters.`);
      else if (have.size >= MAX_FILTERS && !have.has(f.name)) problems.add(`This group already has ${MAX_FILTERS} replies. Remove one first with /stopfilter.`);
      else {
        await d.db.prepare("INSERT INTO filters (chat_id, keyword, reply) VALUES (?, ?, ?) ON CONFLICT(chat_id, keyword) DO UPDATE SET reply = excluded.reply").bind(chatId, f.name, reply).run();
        have.add(f.name);
        if (!saved.includes(f.name)) saved.push(f.name);
      }
    }
    const ok = saved.length ? [`✅ Saved: ${saved.map((n) => `/${n}`).join(", ")}\nSend the command, or just the word.`] : [];
    await say([...ok, ...problems].join("\n\n"));
    if (saved.length) await syncMenu(replies, chatId, GROUP_COMMANDS, RESERVED);
    return;
  }
  if (c.cmd === "stopfilter") {
    const name = slug(c.args[0] ?? "");
    const r = await d.db.prepare("DELETE FROM filters WHERE chat_id = ? AND keyword = ?").bind(chatId, name).run();
    if ((r.meta?.changes ?? 0) === 0) return void (await say("No saved reply with that name. See them with /filters, then send <code>/stopfilter name</code>.\nReplies from your alert buttons change with /buttons."));
    await say(`🗑 Removed /${name}.`);
    await syncMenu(replies, chatId, GROUP_COMMANDS, RESERVED);
    return;
  }
  const ws = await chatWatches(d.db, chatId);
  if (!ws.length) {
    await say("No tokens here yet. Send /add first.");
    return;
  }
  if (c.cmd === "remove") {
    const {targets, words} = pickTargets(ws, c.args.length ? [...c.args, c.args.at(-1)!] : []);
    if (!c.args.length || targets.length !== 1 || words.length !== c.args.length) {
      await say("Send it with the token, like /remove $ROADSTER or /remove 0x…");
      return;
    }
    await d.db.prepare("DELETE FROM watches WHERE id = ?").bind(targets[0].id).run();
    await say(`🗑 Removed ${nameOf(targets[0])}.`);
    return;
  }
  const {targets, words} = pickTargets(ws, c.args);
  const ids = targets.map((w) => w.id);
  const forWhom = targets.length === 1 ? nameOf(targets[0]) : `all ${targets.length} tokens here`;
  if (c.cmd === "settings") {
    const parts = targets.map((w) => `⚙️ <b>${w.token === "*" ? "All memeko tokens" : `$${esc(w.symbol)}`}</b>\n${describe(w).join("\n")}`);
    await say(parts.join("\n\n"), {reply_markup: {inline_keyboard: [[{text: "⚙️ Change settings", url: deepLink(bot, "s", chatId)}]]}});
    return;
  }
  if (c.cmd === "test") {
    for (const w of targets.slice(0, 3)) await sendTest(d, chatId, w);
    return;
  }
  if (c.cmd === "pause" || c.cmd === "resume") {
    for (const id of ids) await d.db.prepare("UPDATE watches SET paused = ? WHERE id = ?").bind(c.cmd === "pause" ? 1 : 0, id).run();
    await say(c.cmd === "pause" ? `⏸ Paused alerts for ${forWhom}.` : `▶️ Alerts on for ${forWhom}.`);
    return;
  }
  if (c.cmd === "media") {
    if (/^off$/i.test(words[0] ?? "")) {
      for (const id of ids) await d.db.prepare("UPDATE watches SET media_type = NULL, media_id = NULL WHERE id = ?").bind(id).run();
      await say(`Media removed for ${forWhom}.`);
      return;
    }
    const media = MEDIA_OF(m.reply_to_message) ?? MEDIA_OF(m);
    if (!media) {
      await say("Reply to a GIF, video or photo with /media. Send <code>/media off</code> to remove it.");
      return;
    }
    for (const id of ids) await d.db.prepare("UPDATE watches SET media_type = ?, media_id = ? WHERE id = ?").bind(media[0], media[1], id).run();
    await say(`Media set for ${forWhom}. Every buy alert shows this now.`);
    return;
  }
  const key = COMMAND_FIELD[c.cmd];
  // Buttons keep their line breaks; everything else is one word.
  const raw = key === "buttons" ? c.rest.replace(new RegExp(`\\s+${(c.args.at(-1) ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), words.length === c.args.length ? "$&" : "") : words.join(" ");
  const v = raw ? parseValue(key, raw) : null;
  if (!v) {
    await say(`${FIELDS[key].label}: ${FIELDS[key].prompt.replace("Send", `Send /${c.cmd} with`)}`);
    return;
  }
  await saveField(d, ids, key, v.value);
  await say(`✅ ${FIELDS[key].label} for ${forWhom}: ${v.shown}`);
  // The buttons also answer as commands (/website, /x …).
  if (key === "buttons") await syncMenu(replies, chatId, GROUP_COMMANDS, RESERVED);
}

/** Checks the person is an admin of the chat and the bot is in it; starts the setup there. */
async function openChat(d: Deps, userId: number, chatId: string, kind: "g" | "s") {
  const me = String(userId);
  const chat = await d.tg.call<any>("getChat", {chat_id: chatId});
  if (!chat.ok) {
    await d.tg.send(me, "I'm not in that chat yet. Add me to the group or channel first (as admin in channels), then try again.", {reply_markup: pickKeyboard});
    return;
  }
  if (!(await isAdmin(d, chatId, userId))) {
    await d.tg.send(me, "Only admins of that chat can set up the buy bot.");
    return;
  }
  await saveChat(d, chat.result);
  const title = await chatTitle(d, chatId);
  const ws = kind === "s" ? await chatWatches(d.db, chatId) : [];
  if (ws.length) {
    await setSession(d, userId, {chat: chatId, step: null});
    const v = await listView(d, chatId);
    await d.tg.send(me, v.text, {reply_markup: v.markup});
    return;
  }
  await setSession(d, userId, {chat: chatId, step: "ca"});
  await d.tg.send(me, `✅ ${esc(title)}`, {reply_markup: {remove_keyboard: true}});
  await d.tg.send(me, CA_PROMPT(title), {reply_markup: {inline_keyboard: [[back(`c:list:${chatId}`)]]}});
}

async function showSettings(d: Deps, to: string, w: Watch, editMessageId?: number) {
  const text = settingsText(w, await chatTitle(d, w.chat_id));
  const markup = settingsKeyboard(w);
  if (editMessageId) {
    const r = await d.tg.call("editMessageText", {chat_id: to, message_id: editMessageId, text, parse_mode: "HTML", reply_markup: markup});
    if (r.ok || /not modified/i.test(r.description ?? "")) return;
  }
  await d.tg.send(to, text, {reply_markup: markup});
}

/** Adds buy alerts for a token to the group or channel being set up. */
async function addFromPrivate(d: Deps, userId: number, chat: string, text: string) {
  const me = String(userId);
  const r = await addWatch(d, chat, text);
  if ("error" in r) {
    await d.tg.send(me, r.error);
    return;
  }
  await setSession(d, userId, {chat, step: null, wid: r.watch.id});
  await d.tg.send(me, `${addedText(r.watch, r.pools, r.memeko)}\n\nSet it up with the buttons below.`, {reply_markup: settingsKeyboard(r.watch)});
  await d.tg.send(chat, `✅ Buy alerts for ${nameOf(r.watch)} are on.`);
}

/** Everything for groups: add the bot, the guide, and the chat picker. */
async function groupHome(d: Deps, me: string) {
  if (tradeOn(d.env)) await visit(d.db, me, "t:alerts");
  await d.tg.send(me, welcomeText(), {reply_markup: welcomeButtons(await botUsername(d), tradeOn(d.env))});
  await d.tg.send(me, "Pick the group or channel to set up 👇", {reply_markup: pickKeyboard});
}

async function onPrivate(d: Deps, m: Msg) {
  const userId: number = m.from?.id;
  if (!userId) return;
  const me = String(userId);
  if (m.chat_shared?.chat_id) {
    await openChat(d, userId, String(m.chat_shared.chat_id), "s");
    return;
  }
  const text: string = (m.text ?? "").trim();
  const c = parseCommand(text);
  const s = await getSession(d, userId);
  if (await onTradeMessage(d, m, c, s?.step ?? null, RESERVED)) return;
  if (c?.cmd === "start" || c?.cmd === "add" || c?.cmd === "settings") {
    const verify = c.cmd === "start" ? parseVerifyStart(c.args[0]) : null;
    if (verify) return startVerify({db: d.db, tg: d.tg, now: d.now}, userId, verify);
    const p = parseStart(c.args[0]);
    if (p) return openChat(d, userId, p.chat, p.kind);
    return groupHome(d, me);
  }
  if (c?.cmd === "leaderboard") {
    const v = await leaderboardView(d.db, c.args[0], d.now ?? Date.now());
    await d.tg.send(me, v.text, {reply_markup: withBack(d, me, v.markup)});
    return;
  }
  if (c?.cmd === "stickers") {
    const v = await stickersView(d.db);
    await d.tg.send(me, v.text, {reply_markup: withBack(d, me, v.markup)});
    return;
  }
  if (c?.cmd === "help") {
    const g = guideMenu();
    await d.tg.send(me, g.text, {reply_markup: withBack(d, me, g.markup)});
    return;
  }
  if (!s) {
    await d.tg.send(me, "Pick the group or channel to set up 👇", {reply_markup: pickKeyboard});
    return;
  }
  // Re-check admin on every change: people can lose admin rights.
  if (!(await isAdmin(d, s.chat, userId))) {
    await d.tg.send(me, "You're no longer an admin of that chat.");
    return;
  }
  if (s.step === "ca" || !s.step) {
    if (text) await addFromPrivate(d, userId, s.chat, text);
    return;
  }
  const w = await d.db.prepare("SELECT * FROM watches WHERE id = ? AND chat_id = ?").bind(s.wid ?? -1, s.chat).first<Watch>();
  if (!w) {
    await setSession(d, userId, {chat: s.chat, step: "ca"});
    await d.tg.send(me, "That token was removed. Send a token address to add one.");
    return;
  }
  const done = async (note: string) => {
    await setSession(d, userId, {chat: s.chat, step: null, wid: w.id});
    await d.tg.send(me, note);
    await showSettings(d, me, (await getWatch(d, w.id))!);
  };
  if (s.step === "media") {
    if (/^off$/i.test(text)) {
      await d.db.prepare("UPDATE watches SET media_type = NULL, media_id = NULL WHERE id = ?").bind(w.id).run();
      return done(`Media removed for ${nameOf(w)}.`);
    }
    const media = MEDIA_OF(m);
    if (!media) return void (await d.tg.send(me, MEDIA_PROMPT));
    await d.db.prepare("UPDATE watches SET media_type = ?, media_id = ? WHERE id = ?").bind(media[0], media[1], w.id).run();
    return done(`Media set for ${nameOf(w)}. Every buy alert shows this now.`);
  }
  const v = parseValue(s.step, text);
  if (!v) return void (await d.tg.send(me, FIELDS[s.step].prompt));
  await saveField(d, [w.id], s.step, v.value);
  return done(`✅ ${FIELDS[s.step].label} for ${nameOf(w)}: ${v.shown}`);
}

async function onCallback(d: Deps, q: any) {
  const userId: number = q.from?.id;
  const data: string = q.data ?? "";
  const me = String(userId);
  const msgId: number | undefined = q.message?.message_id;
  const answer = (text?: string) => d.tg.call("answerCallbackQuery", {callback_query_id: q.id, ...(text ? {text} : {})});

  if (data.startsWith("t:")) return onTradeTap(d, q, () => groupHome(d, me));
  // The guide: pages open in the same message, in groups and in private.
  const hm = /^h:([a-z]+)$/.exec(data);
  if (hm) {
    const where = String(q.message?.chat?.id ?? me);
    if (hm[1] === "cmds" || hm[1] === "all") {
      await answer();
      await d.tg.send(where, helpText(), {reply_markup: {inline_keyboard: [[back("h:menu")]]}});
      return;
    }
    const menu = guideMenu();
    const page = hm[1] === "menu" ? {...menu, markup: withBack(d, where, menu.markup)} : guidePage(hm[1]);
    await answer();
    if (!page) return;
    const r = msgId ? await d.tg.call("editMessageText", {chat_id: where, message_id: msgId, text: page.text, parse_mode: "HTML", link_preview_options: {is_disabled: true}, reply_markup: page.markup}) : {ok: false};
    if (!r.ok && !/not modified/i.test(String((r as {description?: string}).description ?? ""))) await d.tg.send(where, page.text, {reply_markup: page.markup});
    return;
  }
  const vm = /^v:(\d{1,15}):([0-5])$/.exec(data);
  if (vm) return onVerifyTap({db: d.db, tg: d.tg, now: d.now}, q, Number(vm[1]), Number(vm[2]));
  const gr = /^gr:(-?\d{1,20})$/.exec(data);
  if (gr) {
    const rules = (await getSettings(d.db, gr[1], d.now)).rules;
    if (!rules) return void (await answer("No rules set."));
    const plainRules = rules.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    if (plainRules.length <= 190) return void (await d.tg.call("answerCallbackQuery", {callback_query_id: q.id, text: plainRules, show_alert: true}));
    const sent = await d.tg.send(me, `📜 <b>Rules</b>\n\n${rules}`);
    return void (await answer(sent.ok ? "Sent you the rules in private." : "Open a private chat with me first, then tap again."));
  }
  const gm = /^g([st]):(-?\d{1,20})(?::([a-zA-Z]+))?$/.exec(data);
  if (gm) {
    const chatId = gm[2];
    if (!(await isAdmin(d, chatId, userId))) return void (await answer("Only admins of that chat can do this."));
    const s = gm[1] === "t" && gm[3] ? await guardToggle(d.db, chatId, gm[3], d.now) : await getSettings(d.db, chatId, d.now);
    await answer(gm[1] === "t" ? "Saved" : undefined);
    if (!s) return;
    await d.tg.call("editMessageText", {chat_id: me, message_id: msgId, text: guardMenuText(await chatTitle(d, chatId), s), parse_mode: "HTML", reply_markup: guardKeyboard(chatId, s)});
    return;
  }
  const pm = /^pv:(-\d{1,20}):([0-5])$/.exec(data);
  if (pm) return onPortalTap({db: d.db, tg: d.tg, now: d.now}, q, pm[1], Number(pm[2]));
  const rc = /^rc:(\d{1,12})$/.exec(data);
  if (rc) {
    const chatId = String(q.message?.chat?.id ?? "");
    if (!chatId || !(await isAdmin(d, chatId, userId))) return void (await answer("Only admins can cancel a raid."));
    const ended = await endRaid(d.db, d.tg, chatId, d.now ?? Date.now(), Number(rc[1]));
    return void (await answer(ended ? "Raid cancelled" : "This raid is already over."));
  }
  const rm = /^r:([sldxt]):(\d{5,25})(?::(\d{1,3}))?$/.exec(data);
  if (rm) {
    const chatId = String(q.message?.chat?.id ?? "");
    if (!chatId || !(await isAdmin(d, chatId, userId))) return void (await answer("Only admins can start a raid."));
    if (rm[1] === "x") {
      await answer();
      await d.tg.call("deleteMessage", {chat_id: chatId, message_id: msgId});
      return;
    }
    const draft = await raidDraft(d, chatId, rm[2]);
    const saved: RaidOptions = draft?.o ?? (await chatRaidDefaults(d.db, chatId));
    const base: RaidOptions = {...saved, minutes: rm[3] ? Math.min(MAX_MINUTES, Math.max(1, Number(rm[3]))) : saved.minutes};
    if (rm[1] === "t") {
      await answer();
      await d.tg.call("editMessageReplyMarkup", {chat_id: chatId, message_id: msgId, reply_markup: offerButtons(rm[2], base.minutes, saved.minutes)});
      return;
    }
    const t = base.targets;
    const o: RaidOptions =
      rm[1] === "d"
        ? {...base, targets: {likes: t.likes * 2, retweets: t.retweets * 2, replies: t.replies * 2, bookmarks: t.bookmarks * 2}}
        : {...base, lock: rm[1] === "l" ? true : base.lock};
    const from = findPost(q.message?.reply_to_message?.text ?? q.message?.reply_to_message?.caption ?? "");
    const url = draft?.url ?? (from?.tweetId === rm[2] ? from.url : `https://x.com/i/web/status/${rm[2]}`);
    const err = await startRaid(d.db, d.tg, chatId, {tweetId: rm[2], url, ...o}, d.now ?? Date.now());
    if (err) return void (await answer(err.replace(/<[^>]+>/g, "")));
    await answer("Raid started ⚔️");
    // The raid card shows the post, so the offer and the message with the link go away.
    await removeMessages(d, chatId, [msgId, ...(draft?.gone ?? []), from?.tweetId === rm[2] ? q.message?.reply_to_message?.message_id : undefined]);
    return;
  }
  // Leaderboard: pages and tabs open in the same message, for anyone.
  const lb = /^lb:(free|tour):(\d{1,2})$/.exec(data);
  if (lb) {
    const now = d.now ?? Date.now();
    const v = lb[1] === "free" ? await freeView(d.db, Number(lb[2]), now) : await tourView(d.db, now);
    await answer();
    if (msgId) await d.tg.call("editMessageText", {chat_id: String(q.message?.chat?.id ?? me), message_id: msgId, text: v.text, parse_mode: "HTML", link_preview_options: {is_disabled: true}, reply_markup: withBack(d, String(q.message?.chat?.id ?? me), v.markup)});
    return;
  }
  if (data === "c:home") {
    await answer();
    await d.db.prepare("DELETE FROM meta WHERE key = ?").bind(`sess:${userId}`).run();
    if (msgId) await d.tg.call("deleteMessage", {chat_id: me, message_id: msgId});
    return groupHome(d, me);
  }
  const cm = /^c:(add|list):(-?\d{1,20})$/.exec(data);
  if (cm) {
    const chatId = cm[2];
    if (!(await isAdmin(d, chatId, userId))) return void (await answer("Only admins of that chat can do this."));
    await answer();
    if (cm[1] === "add") {
      await setSession(d, userId, {chat: chatId, step: "ca"});
      await d.tg.send(me, CA_PROMPT(await chatTitle(d, chatId)), {reply_markup: {inline_keyboard: [[back(`c:list:${chatId}`)]]}});
    } else {
      const v = await listView(d, chatId);
      await d.tg.call("editMessageText", {chat_id: me, message_id: msgId, text: v.text, parse_mode: "HTML", reply_markup: v.markup});
    }
    return;
  }
  const wm = /^w:(\d{1,12}):([a-z]+)$/.exec(data);
  if (!wm) return void (await answer());
  const w = await getWatch(d, Number(wm[1]));
  if (!w) return void (await answer("This token was removed."));
  if (!(await isAdmin(d, w.chat_id, userId))) return void (await answer("Only admins of that chat can do this."));
  const act = wm[2];
  const refresh = async (note?: string) => {
    await answer(note);
    await showSettings(d, me, (await getWatch(d, w.id))!, msgId);
  };
  if (act === "open") {
    await setSession(d, userId, {chat: w.chat_id, step: null, wid: w.id});
    return refresh();
  }
  if (act === "pause") {
    await d.db.prepare("UPDATE watches SET paused = ? WHERE id = ?").bind(w.paused ? 0 : 1, w.id).run();
    return refresh(w.paused ? "Alerts on" : "Paused");
  }
  if (act === "test") {
    await answer("Test alert sent to the chat");
    return sendTest(d, w.chat_id, w);
  }
  if (act === "del") {
    await d.db.prepare("DELETE FROM watches WHERE id = ?").bind(w.id).run();
    await answer("Removed");
    const v = await listView(d, w.chat_id);
    await d.tg.call("editMessageText", {chat_id: me, message_id: msgId, text: v.text, parse_mode: "HTML", reply_markup: v.markup});
    return;
  }
  if (act === "source") {
    const next = NEXT_SOURCE[w.source] ?? "all";
    await saveField(d, [w.id], "source", next);
    return refresh(SOURCE_LABEL[next]);
  }
  if (isField(act) && TOGGLES[act]) {
    const cur = Number(w[FIELDS[act].col]);
    await saveField(d, [w.id], act, cur ? 0 : 1);
    return refresh(`${FIELDS[act].label}: ${cur ? "off" : "on"}`);
  }
  if (act === "media" || isField(act)) {
    await answer();
    await setSession(d, userId, {chat: w.chat_id, step: act as Step, wid: w.id});
    await d.tg.send(me, act === "media" ? MEDIA_PROMPT : FIELDS[act as FieldKey].prompt, {reply_markup: {inline_keyboard: [[back(`w:${w.id}:open`)]]}});
    return;
  }
  await answer();
}
