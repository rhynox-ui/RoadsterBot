// Roadster game news in groups: city records, tournaments about to start, winners and last week's top drivers.
// On in the project's own group; every other group's admin can turn it on with /gamenews on. Runs once a minute from the cron.
import {getMeta, setMeta} from "./db";
import {esc} from "./format";
import {core, GAME, lapTime, left, loadTour, place, type PastEvent, type TourEvent} from "./leaderboard";
import {activeRaid} from "./raid";
import type {Telegram} from "./telegram";

const HOME = "@Roadstarcore";
const DAY = 86_400_000;
const HOUR = 3_600_000;
const MOST_A_DAY = 5;
const MOST_RECORDS_A_DAY = 3;

interface RecordNews {code: string; city: string; track: string; cars: string; timeMs: number; at: number; name: string; before: string}
interface GameNews {records: RecordNews[]; week: {id: number; ended: number; top: {name: string; points: number}[]}}
export interface Post {key: string; text: string; button: {text: string; url: string}}

const num = (n: number) => n.toLocaleString("en-US");

function startPost(e: TourEvent, now: number): Post {
  const short = e.free ? 0 : e.minPlayers - e.players;
  return {
    key: `news:start:${e.id}`,
    text: [
      `⏰ <b>${esc(e.name)}</b> starts in ${left(e.starts - now / 1000)}${e.city ? ` in ${esc(e.city)}` : ""}!`,
      `${num(e.players)} joined${short > 0 ? ` · needs ${short} more to run` : ""} · ${e.free ? `free to enter${e.prize ? ` · prize: ${esc(e.prize)}` : ""}` : `entry ${core(e.entry)}`}`,
    ].join("\n"),
    button: {text: "🏆 Join", url: `${GAME}/tools/#/tournament`},
  };
}

function winnersPost(p: PastEvent): Post {
  return {
    key: `news:win:${p.id}`,
    text: [
      `🏆 <b>${esc(p.name)}: final results</b>`,
      ...(p.free && p.prize ? [`Prize: ${esc(p.prize)}`] : []),
      ...p.winners.slice(0, 3).map((w) => `${place(w.place)} <b>${esc(w.username)}</b>${w.prize !== "0" ? ` · ${core(w.prize)}` : ` · ${num(w.points)} pts`}`),
      "Congratulations!",
    ].join("\n"),
    button: {text: "Full results", url: `${GAME}/leaderboard/#tournament`},
  };
}

/** Everything worth a post right now, most urgent first. Old news never comes back after a stop. */
export function newsPosts(news: GameNews | null, tour: {events: TourEvent[]; past: PastEvent[]} | null, now: number): Post[] {
  const t = now / 1000;
  const starts = (tour?.events ?? []).filter((e) => e.live && e.phase === "registration" && e.players > 0 && e.starts > t && e.starts - t <= 3600);
  const wins = (tour?.past ?? []).filter((p) => p.winners.length > 0 && p.ends && t - p.ends < 86_400);
  const cities = new Set<string>(); // newest first: only the latest record of a city
  const records = (news?.records ?? []).filter((r) => now - r.at < 2 * HOUR && r.name !== r.before && !cities.has(r.track) && cities.add(r.track));
  const week = news?.week;
  return [
    ...starts.map((e) => startPost(e, now)),
    ...wins.map(winnersPost),
    ...(week && week.top.length > 0 && now - week.ended < DAY
      ? [{
          key: `news:week:${week.id}`,
          text: ["📅 <b>Last week's top drivers</b>", ...week.top.map((d, i) => `${place(i + 1)} <b>${esc(d.name)}</b> · ${num(d.points)} league points`), "A new week has started. Everyone begins at zero."].join("\n"),
          button: {text: "🏎 Race now", url: `${GAME}/race/`},
        }]
      : []),
    ...records.map((r) => ({
      key: `news:record:${r.code}`,
      text: `🏁 <b>${esc(r.name)}</b> took the ${esc(r.city)} record${r.cars === "stock" ? " for the standard car" : ""} from <b>${esc(r.before)}</b>: <b>${lapTime(r.timeMs)}</b>\nCan you beat it?`,
      button: {text: "🏎 Race this time", url: `${GAME}/race/?beat=${encodeURIComponent(r.code)}`},
    })),
  ];
}

const setting = (chatId: string) => `gamenews:${chatId}`;

/** The project's own group. Looked up by its public name once a day. */
async function homeChat(db: D1Database, tg: Telegram, now: number): Promise<string | null> {
  const saved = await getMeta(db, "news:home");
  if (saved && now - saved.ts < DAY) return saved.value || null;
  const r = await tg.call<{id: number}>("getChat", {chat_id: HOME});
  const id = r.ok && r.result?.id ? String(r.result.id) : saved?.value ?? "";
  await setMeta(db, "news:home", id, now);
  return id || null;
}

async function newsChats(db: D1Database, tg: Telegram, now: number): Promise<string[]> {
  const {results} = await db.prepare("SELECT key, value FROM meta WHERE key LIKE 'gamenews:%'").all<{key: string; value: string}>();
  const chats = new Map(results.map((r) => [r.key.slice("gamenews:".length), r.value === "on"]));
  const home = await homeChat(db, tg, now);
  if (home && !chats.has(home)) chats.set(home, true);
  return [...chats].filter(([, on]) => on).map(([id]) => id);
}

export async function gameNewsCommand(db: D1Database, chatId: string, arg: string | undefined): Promise<string> {
  const v = (arg ?? "").toLowerCase();
  if (v !== "on" && v !== "off") {
    const on = (await getMeta(db, setting(chatId)))?.value ?? ((await getMeta(db, "news:home"))?.value === chatId ? "on" : "off");
    return `Roadster game news is <b>${on}</b> here.\n<code>/gamenews on</code> or <code>/gamenews off</code>: city records, tournaments starting, winners and the week's top drivers. At most ${MOST_A_DAY} posts a day.`;
  }
  await setMeta(db, setting(chatId), v);
  return v === "on" ? `✅ I'll post Roadster game news here, at most ${MOST_A_DAY} posts a day.` : "Roadster game news is off here. /leaderboard still works.";
}

async function loadNews(): Promise<GameNews | null> {
  const r = await fetch(`${GAME}/api/news`, {signal: AbortSignal.timeout(8_000)}).catch(() => null);
  const d = r?.ok ? ((await r.json().catch(() => null)) as GameNews | null) : null;
  return Array.isArray(d?.records) && Array.isArray(d?.week?.top) ? d : null;
}

export async function newsCron(d: {db: D1Database; tg: Telegram}, now = Date.now()): Promise<void> {
  const {db, tg} = d;
  const chats = await newsChats(db, tg, now);
  if (!chats.length) return;
  const [news, tour] = await Promise.all([loadNews(), loadTour(db, now)]);
  // Old saved tournament numbers are fine to show when asked, but not to announce.
  const posts = newsPosts(news, tour && !tour.old ? tour.data : null, now);
  if (!posts.length) return;
  for (const chat of chats) {
    if (await activeRaid(db, chat)) continue; // it waits; the raid stays in front
    const {results} = await db.prepare("SELECT log_key AS k FROM sent WHERE chat_id = ? AND log_key LIKE 'news:%' AND ts > ?").bind(chat, now - DAY).all<{k: string}>();
    const records = results.filter((r) => r.k.startsWith("news:record:")).length;
    if (results.length >= MOST_A_DAY) continue;
    for (const p of posts) {
      if (p.key.startsWith("news:record:") && records >= MOST_RECORDS_A_DAY) continue;
      const mine = await db.prepare("INSERT OR IGNORE INTO sent (chat_id, log_key, ts) VALUES (?, ?, ?)").bind(chat, p.key, now).run();
      if (!mine.meta.changes) continue;
      const r = await tg.send(chat, p.text, {reply_markup: {inline_keyboard: [[p.button]]}});
      if (!r.ok) {
        console.log("news", r.description);
        // Too busy: try again next minute. Any other refusal (removed, not allowed to write) is not repeated.
        if (r.error_code === 429) await db.prepare("DELETE FROM sent WHERE chat_id = ? AND log_key = ?").bind(chat, p.key).run();
      }
      break; // one post a minute in each chat
    }
  }
}
