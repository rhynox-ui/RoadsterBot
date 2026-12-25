// Quick replies for groups: /website, /ca, /x … or just the word. Anyone can ask; only admins set them.
import {chatWatches, getMeta, setMeta} from "./db";
import {esc, readLinks} from "./format";
import {getToken} from "./market";
import type {Telegram} from "./telegram";

export interface ReplyDeps {
  db: D1Database;
  tg: Telegram;
  site: string;
  now?: number;
}

export const MAX_FILTERS = 30;
export const MAX_REPLY = 1000;
/** At most this many quick replies per chat per minute, so nobody can use them to block buy alerts. */
const PER_MINUTE = 8;
/** The same answer isn't repeated within this time. */
const REPEAT_MS = 5_000;

/** "Website" → website, "Join us" → join_us, "/CA" → ca. Empty when it can't be a Telegram command. */
export const slug = (s: string) =>
  s
    .trim()
    .replace(/^\//, "")
    .toLowerCase()
    .replace(/[\s-]+/g, "_")
    .replace(/[^a-z0-9_]/g, "")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);

/** "website https://…", "/website - https://…" or "rules Be nice\nNo spam" → name and text. */
export function parseFilter(rest: string): {name: string; text: string} | null {
  const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest.trim());
  if (!m) return null;
  const raw = m[1].replace(/^\//, "").toLowerCase();
  if (!/^[a-z0-9_]{1,32}$/.test(raw)) return null;
  return {name: raw, text: (m[2] ?? "").replace(/^[-–:|]\s+/, "").trim()};
}

/** Saved text, safe for Telegram. An address on its own becomes tap-to-copy (inside a link it's left alone). */
export const replyHtml = (text: string) => esc(text).replace(/(^|[\s:])(0x[0-9a-fA-F]{40})(?=$|[\s.,])/g, "$1<code>$2</code>");

export interface QuickReply {
  name: string;
  /** Telegram HTML. */
  html: string;
  about: string;
  /** Saved with /filter (the others come from the buttons and the token by themselves). */
  saved: boolean;
}

/** Everything this chat answers to: saved filters first, then its alert buttons, then the token itself. */
export async function quickReplies(d: Pick<ReplyDeps, "db" | "site">, chatId: string, reserved: ReadonlySet<string>): Promise<QuickReply[]> {
  const out = new Map<string, QuickReply>();
  const add = (r: QuickReply) => {
    if (r.name && !reserved.has(r.name) && !out.has(r.name)) out.set(r.name, r);
  };
  const saved = await d.db.prepare("SELECT keyword, reply FROM filters WHERE chat_id = ? ORDER BY keyword").bind(chatId).all<{keyword: string; reply: string}>();
  for (const f of saved.results ?? []) add({name: f.keyword, html: replyHtml(f.reply), about: f.reply.replace(/\s+/g, " ").slice(0, 60), saved: true});
  const ws = await chatWatches(d.db, chatId);
  for (const w of ws) for (const l of readLinks(w)) add({name: slug(l.text), html: `<b>${esc(l.text)}</b>\n${esc(l.url)}`, about: l.text, saved: false});
  const tokens = ws.filter((w) => w.token !== "*");
  if (tokens.length) {
    const rows = await Promise.all(
      tokens.map(async (w) => {
        const t = await getToken(d.db, w.token);
        const page = `${d.site}/token/${w.token}/`;
        const gecko = `https://www.geckoterminal.com/core/tokens/${w.token}`;
        return {sym: `<b>$${esc(w.symbol)}</b>`, ca: w.token, buy: t?.memeko ? page : gecko, chart: t?.memeko && !t.graduated ? page : gecko};
      }),
    );
    add({name: "ca", html: rows.map((r) => `${r.sym}\n<code>${r.ca}</code>`).join("\n\n"), about: "Token address", saved: false});
    add({name: "buy", html: rows.map((r) => `🟢 Buy ${r.sym}\n${r.buy}`).join("\n\n"), about: "Where to buy", saved: false});
    add({name: "chart", html: rows.map((r) => `📊 ${r.sym} chart\n${r.chart}`).join("\n\n"), about: "Chart", saved: false});
  }
  return [...out.values()];
}

/** False when this answer was just given, or the chat asked for too many in a minute. */
export async function mayAnswer(db: D1Database, chatId: string, name: string, now: number): Promise<boolean> {
  const key = `qr:${chatId}`;
  const recent = (JSON.parse((await getMeta(db, key))?.value ?? "[]") as [string, number][]).filter(([, t]) => now - t < 60_000);
  if (recent.length >= PER_MINUTE || recent.some(([n, t]) => n === name && now - t < REPEAT_MS)) return false;
  await setMeta(db, key, JSON.stringify([...recent, [name, now]]), now);
  return true;
}

/** Answers "/website" or "Website" (the whole message). Returns true when it was one of the chat's replies. */
export async function answerQuick(d: ReplyDeps, chatId: string, messageId: number, word: string, reserved: ReadonlySet<string>): Promise<boolean> {
  const name = slug(word);
  if (!name || reserved.has(name)) return false;
  const r = (await quickReplies(d, chatId, reserved)).find((x) => x.name === name);
  if (!r) return false;
  if (!(await mayAnswer(d.db, chatId, name, d.now ?? Date.now()))) return true;
  await d.tg.send(chatId, r.html, {reply_to_message_id: messageId});
  return true;
}

export type Command = {command: string; description: string};

/** Puts the chat's own replies at the top of its "/" menu. Only calls Telegram when the list changed. */
export async function syncMenu(d: ReplyDeps, chatId: string, base: Command[], reserved: ReadonlySet<string>): Promise<void> {
  const own = (await quickReplies(d, chatId, reserved)).map((r) => ({command: r.name, description: (r.about || r.name).slice(0, 100)}));
  const commands = [...own, ...base].slice(0, 100);
  const mark = JSON.stringify(commands);
  const key = `menu:${chatId}`;
  if ((await getMeta(d.db, key))?.value === mark) return;
  const r = await d.tg.call("setMyCommands", {commands, scope: {type: "chat", chat_id: chatId}});
  // A refusal for this chat (removed, channel) is noted too: it's only asked again when the list changes.
  if (r.ok || (r.error_code && r.error_code !== 429 && r.error_code < 500)) await setMeta(d.db, key, mark);
}

/** Every group with a token or a filter. */
export async function syncAllMenus(d: ReplyDeps, base: Command[], reserved: ReadonlySet<string>): Promise<void> {
  const r = await d.db
    .prepare("SELECT chat_id FROM chats WHERE type != 'channel' AND (chat_id IN (SELECT chat_id FROM watches) OR chat_id IN (SELECT chat_id FROM filters)) ORDER BY updated_at DESC LIMIT 200")
    .all<{chat_id: string}>();
  for (const c of r.results ?? []) await syncMenu(d, c.chat_id, base, reserved);
}
