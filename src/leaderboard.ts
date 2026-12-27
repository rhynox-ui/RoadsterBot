// The Roadster game's leaderboard in Telegram: /leaderboard. Reads the website's public numbers; it can't change anything.
// Free mode and tournaments are separate boards, as on the website.
import {getMeta, setMeta} from "./db";
import {esc} from "./format";

export const GAME = "https://roadsterx.site";
const PER_PAGE = 10;
const FRESH_MS = 15_000;

export interface Driver {rank: number; username: string; totalPoints: number; bestLapMs: number | null; laps: number; distanceKm: number}
export interface FreeBoard {entries: Driver[]; totals: {players: number; points: number; distanceKm: number}}
interface Row {rank: number; username: string; points: number}
export interface TourEvent {id: number; name: string; city?: string; free: boolean; prize: string | null; live: boolean; phase: string; starts: number; ends: number; opens: number; results: number; entry: string; players: number; minPlayers: number; pot: string; board: Row[]}
export interface PastEvent {id: number; name: string; free: boolean; prize: string | null; ends: number | null; winners: {place: number; username: string; points: number; prize: string}[]}
interface TourBoard {events: TourEvent[]; past: PastEvent[]}

interface Loaded<T> {data: T; at: number; old: boolean}

/** The website's answer, remembered for a few seconds. If the site doesn't answer, the last saved one is used. */
async function load<T>(db: D1Database, key: string, path: string, good: (d: any) => boolean, now: number): Promise<Loaded<T> | null> {
  const saved = await getMeta(db, key);
  const have = saved ? {data: JSON.parse(saved.value) as T, at: saved.ts} : null;
  if (have && now - have.at < FRESH_MS) return {...have, old: false};
  try {
    const r = await fetch(`${GAME}${path}`, {signal: AbortSignal.timeout(8_000)});
    const data = r.ok ? ((await r.json()) as T) : null;
    if (data && good(data)) {
      await setMeta(db, key, JSON.stringify(data), now);
      return {data, at: now, old: false};
    }
    console.log("leaderboard", path, r.status);
  } catch (e) {
    console.log("leaderboard", path, String((e as Error)?.message ?? e).slice(0, 200));
  }
  return have ? {...have, old: true} : null;
}
export const loadFree = (db: D1Database, now: number) => load<FreeBoard>(db, "lb:free", "/api/leaderboard?limit=100", (d) => Array.isArray(d?.entries) && !!d.totals, now);
export const loadTour = (db: D1Database, now: number) => load<TourBoard>(db, "lb:tour", "/api/tournament", (d) => Array.isArray(d?.events) && Array.isArray(d?.past), now);

const num = (n: number, digits = 0) => n.toLocaleString("en-US", {maximumFractionDigits: digits});
export const place = (n: number) => ["🥇", "🥈", "🥉"][n - 1] ?? `<b>${n}.</b>`;
/** 94404 → 1:34.40 */
export const lapTime = (ms: number) => {
  const c = Math.round(ms / 10);
  return `${Math.floor(c / 6000)}:${String(Math.floor(c / 100) % 60).padStart(2, "0")}.${String(c % 100).padStart(2, "0")}`;
};
export const left = (s: number) => {
  const m = Math.max(1, Math.ceil(s / 60));
  if (m >= 1440) return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
};
export const core = (wei: string) => `${num(Number(BigInt(wei)) / 1e18, 2)} CORE`;
const details = (e: Driver) => [`${num(e.distanceKm, 1)} km`, `${num(e.laps)} ${e.laps === 1 ? "lap" : "laps"}`, ...(e.bestLapMs ? [`best lap ${lapTime(e.bestLapMs)}`] : [])].join(" · ");
const oldNote = (l: Loaded<unknown>, now: number) => (l.old ? [`<i>The website didn't answer. These are from ${left((now - l.at) / 1000)} ago.</i>`, ""] : []);

type Button = {text: string; url?: string; callback_data?: string};
export interface View {
  text: string;
  markup: {inline_keyboard: Button[][]};
}
const tabs = (on: "free" | "tour"): Button[] => [
  {text: `${on === "free" ? "• " : ""}🏁 Free mode`, callback_data: "lb:free:0"},
  {text: `${on === "tour" ? "• " : ""}🏆 Tournaments`, callback_data: "lb:tour:0"},
];
const links = (tour: boolean): Button[] => [
  {text: "🏎 Play", url: `${GAME}/race/`},
  {text: "Full board", url: `${GAME}/leaderboard/${tour ? "#tournament" : ""}`},
];
const DOWN = "The leaderboard isn't answering right now. Try again in a minute.";

export async function freeView(db: D1Database, page: number, now: number): Promise<View> {
  const l = await loadFree(db, now);
  const {entries, totals} = l?.data ?? {entries: [], totals: null};
  const pages = Math.max(1, Math.ceil(entries.length / PER_PAGE));
  const p = Math.min(Math.max(0, page), pages - 1);
  const rows = entries.slice(p * PER_PAGE, (p + 1) * PER_PAGE).flatMap((e) => [`${place(e.rank)} <b>${esc(e.username)}</b> · ${num(e.totalPoints)} pts`, `      ${details(e)}`]);
  const text = !l
    ? DOWN
    : [
        "🏁 <b>Roadster leaderboard · Free mode</b>",
        `${num(totals!.players)} drivers · ${num(totals!.points)} points · ${num(totals!.distanceKm)} km driven`,
        "",
        ...oldNote(l, now),
        ...(rows.length ? rows : ["No drivers on the board yet. Be the first!"]),
      ].join("\n");
  const move: Button[] = [...(p > 0 ? [{text: "‹ Back", callback_data: `lb:free:${p - 1}`}] : []), ...(p < pages - 1 ? [{text: "Next ›", callback_data: `lb:free:${p + 1}`}] : [])];
  return {text, markup: {inline_keyboard: [...(move.length ? [move] : []), tabs("free"), [{text: "🔄 Refresh", callback_data: `lb:free:${p}`}, ...links(false)]]}};
}

function eventLines(e: TourEvent, now: number): string[] {
  const t = now / 1000;
  const when =
    e.phase === "soon" ? `Registration opens in ${left(e.opens - t)}`
    : e.phase === "registration" ? `🟢 Registration open · racing starts in ${left(e.starts - t)}`
    : e.phase === "racing" ? `🔴 Live · ends in ${left(e.ends - t)}`
    : e.phase === "assessment" ? `⏳ Checking results · ready in ${left(e.results - t)}`
    : "⏳ Final results on the way";
  const prize = e.free ? `Free to enter${e.prize ? ` · prize: ${esc(e.prize)}` : ""}` : `Entry ${core(e.entry)} · pot ${core(e.pot)}`;
  const board = (e.board ?? []).slice(0, PER_PAGE).map((r) => `${place(r.rank)} <b>${esc(r.username)}</b> · ${num(r.points)} pts`);
  return [`<b>${esc(e.name)}</b>`, when, `${num(e.players)} joined${e.phase === "registration" && e.players < e.minPlayers ? ` (needs ${e.minPlayers})` : ""} · ${prize}`, ...(board.length ? board : e.phase === "racing" ? ["No points yet. Take the lead!"] : [])];
}

const wonLine = (w: PastEvent["winners"][number]) => `${place(w.place)} <b>${esc(w.username)}</b> · ${num(w.points)} pts${w.prize !== "0" ? ` · ${core(w.prize)}` : ""}`;

export async function tourView(db: D1Database, now: number): Promise<View> {
  const l = await loadTour(db, now);
  const events = (l?.data.events ?? []).filter((e) => e.live && e.phase !== "cancelled" && e.phase !== "refunding").slice(0, 4);
  const last = l?.data.past[0];
  const text = !l
    ? DOWN
    : [
        "🏆 <b>Roadster leaderboard · Tournaments</b>",
        "",
        ...oldNote(l, now),
        ...(events.length ? events.flatMap((e) => [...eventLines(e, now), ""]) : ["No tournament is open right now.", ""]),
        ...(last ? [`<b>Last winners: ${esc(last.name)}</b>${last.free && last.prize ? ` · prize: ${esc(last.prize)}` : ""}`, ...last.winners.slice(0, PER_PAGE).map(wonLine)] : []),
      ].join("\n").trim();
  return {text, markup: {inline_keyboard: [tabs("tour"), [{text: "🔄 Refresh", callback_data: "lb:tour:0"}, ...links(true)]]}};
}

/** "/leaderboard khanak1q": one driver, in free mode and in the open tournaments. */
export async function driverView(db: D1Database, name: string, now: number): Promise<View> {
  const key = name.replace(/^@/, "").toLowerCase();
  const [free, tour] = await Promise.all([loadFree(db, now), loadTour(db, now)]);
  const is = (r: {username: string}) => r.username.toLowerCase() === key;
  const f = free?.data.entries.find(is);
  const spots = (tour?.data.events ?? []).flatMap((e) => (e.board ?? []).filter(is).map((r) => ({name: e.name, r})));
  const shown = f?.username ?? spots[0]?.r.username;
  const text = !free && !tour
    ? DOWN
    : !shown
      ? `<b>${esc(name.slice(0, 32))}</b> isn't in the top 100 yet.`
      : [
          `🏎 <b>${esc(shown)}</b>`,
          ...(f ? ["", `🏁 Free mode: <b>#${f.rank}</b> · ${num(f.totalPoints)} pts`, details(f)] : []),
          ...spots.flatMap((s) => ["", `🏆 ${esc(s.name)}: <b>#${s.r.rank}</b> · ${num(s.r.points)} pts`]),
        ].join("\n");
  return {text, markup: {inline_keyboard: [tabs("free").map((b) => ({...b, text: b.text.replace("• ", "")})), links(false)]}};
}

/** What "/leaderboard …" shows. */
export function leaderboardView(db: D1Database, arg: string | undefined, now: number): Promise<View> {
  if (!arg || /^free$/i.test(arg)) return freeView(db, 0, now);
  if (/^tournaments?$/i.test(arg)) return tourView(db, now);
  return driverView(db, arg, now);
}
