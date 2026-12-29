// Trading data: up to twenty wallets per person, and every trade. Balances always come from the chain; cost and profit are
// worked out from the trades, so a trade can never be counted twice.
import {generatePrivateKey, privateKeyToAccount} from "viem/accounts";
import {getMeta, setMeta} from "../db";
import type {Env} from "../env";
import {decryptKey, encryptKey} from "./crypto";

/** Kept equal to migrations/0006 by a test. */
export const TRADE_TABLES = `
CREATE TABLE IF NOT EXISTS trade_users (
  user_id TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  enc TEXT NOT NULL,
  slippage INTEGER NOT NULL DEFAULT 500,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  req TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  side TEXT NOT NULL,
  token TEXT NOT NULL DEFAULT '',
  symbol TEXT NOT NULL DEFAULT '',
  decimals INTEGER NOT NULL DEFAULT 18,
  route TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'new',
  hash TEXT,
  nonce INTEGER,
  core TEXT NOT NULL DEFAULT '0',
  tokens TEXT NOT NULL DEFAULT '0',
  fee TEXT NOT NULL DEFAULT '0',
  fee_state TEXT NOT NULL DEFAULT '',
  message_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS trades_user ON trades(user_id, token);
CREATE INDEX IF NOT EXISTS trades_open ON trades(status);
CREATE TABLE IF NOT EXISTS trade_logos (
  token TEXT PRIMARY KEY,
  file_id TEXT NOT NULL,
  own INTEGER NOT NULL DEFAULT 0,
  ts INTEGER NOT NULL
);
`;

/** Kept equal to migrations/0007 by a test. Wallet 1 stays in trade_users; the others are here. */
export const WALLET_TABLES = `
CREATE TABLE IF NOT EXISTS trade_wallets (
  user_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  address TEXT NOT NULL,
  enc TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, n)
);
CREATE TABLE IF NOT EXISTS trade_active (
  user_id TEXT PRIMARY KEY,
  n INTEGER NOT NULL
);
`;
export const MAX_WALLETS = 20;

/** Kept equal to migrations/0008 by a test. */
export const REFER_TABLES = `
CREATE TABLE IF NOT EXISTS trade_refs (
  user_id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  ref_by TEXT NOT NULL DEFAULT '',
  joined_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS trade_refs_by ON trade_refs(ref_by);
`;

/** Kept equal to migrations/0009 by a test. */
export const FLEET_TABLES = `
CREATE TABLE IF NOT EXISTS fleet_sel (
  user_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (user_id, n)
);
CREATE TABLE IF NOT EXISTS fleet_jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  plan TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  told INTEGER NOT NULL DEFAULT 0,
  message_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS fleet_one_open ON fleet_jobs(user_id) WHERE state = 'open';
CREATE TABLE IF NOT EXISTS fleet_items (
  job TEXT NOT NULL,
  n INTEGER NOT NULL,
  amt TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'wait',
  note TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (job, n)
);
`;

/** Kept equal to migrations/0010 by a test. */
export const AUTO_TABLES = `
CREATE TABLE IF NOT EXISTS auto_buy (
  user_id TEXT PRIMARY KEY,
  active INTEGER NOT NULL DEFAULT 0,
  amt TEXT NOT NULL DEFAULT '',
  own TEXT NOT NULL DEFAULT '',
  slip INTEGER NOT NULL DEFAULT 500,
  wallets INTEGER NOT NULL DEFAULT 0
);
`;

/** Kept equal to migrations/0011 by a test. */
export const GONE_TABLES = `
CREATE TABLE IF NOT EXISTS trade_gone (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  address TEXT NOT NULL,
  enc TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS trade_gone_user ON trade_gone(user_id);
`;

/** Tokens that were ever sent to a wallet, and the blocks read for it. Kept equal to migrations/0012 by a test. */
export const FOUND_TABLES = `
CREATE TABLE IF NOT EXISTS wallet_tokens (
  address TEXT NOT NULL,
  token TEXT NOT NULL,
  PRIMARY KEY (address, token)
);
CREATE TABLE IF NOT EXISTS wallet_seen (
  address TEXT PRIMARY KEY,
  low INTEGER NOT NULL,
  high INTEGER NOT NULL
);
`;

/** Columns added to `trades` later. The defaults are right for every older trade: wallet 1, nobody referred them. */
const MORE_COLUMNS: Record<string, string> = {
  w: "INTEGER NOT NULL DEFAULT 1",
  job: "TEXT NOT NULL DEFAULT ''",
  ref_by: "TEXT NOT NULL DEFAULT ''",
  ref_fee: "TEXT NOT NULL DEFAULT '0'",
  ref_state: "TEXT NOT NULL DEFAULT ''",
  ref_hash: "TEXT",
  ref_nonce: "INTEGER",
  ref_at: "INTEGER",
};

const ready = new WeakSet<D1Database>();
/** Trading makes its own tables, apart from the rest of the bot: a problem here can't stop buy alerts. */
export async function ensureTradeTables(db: D1Database): Promise<void> {
  if (ready.has(db)) return;
  await db.batch((TRADE_TABLES + WALLET_TABLES + REFER_TABLES + FLEET_TABLES + AUTO_TABLES + GONE_TABLES + FOUND_TABLES).split(";").map((s) => s.trim()).filter(Boolean).map((s) => db.prepare(s)));
  const have = new Set(((await db.prepare("SELECT name FROM pragma_table_info('trades')").all<{name: string}>()).results ?? []).map((c) => c.name));
  for (const [name, type] of Object.entries(MORE_COLUMNS)) {
    if (have.has(name)) continue;
    await db.prepare(`ALTER TABLE trades ADD COLUMN ${name} ${type}`).run().catch((e) => {
      if (!/duplicate column/i.test(String((e as Error)?.message ?? e))) throw e; // another run was first
    });
  }
  ready.add(db);
}

export interface TradeUser {
  user_id: string;
  address: `0x${string}`;
  enc: string;
  slippage: number;
  /** Which of the person's wallets this is, from 1. */
  n: number;
}

export interface Trade {
  id: number;
  user_id: string;
  /** The wallet that made it. */
  w: number;
  /** The fleet order it is a part of ("" = a trade of its own). */
  job: string;
  /** Who brought this trader ("" = nobody), and their part of the fee in wei. */
  ref_by: string;
  ref_fee: string;
  /** due → sent → paid → told (they were told about it). */
  ref_state: "" | "due" | "sent" | "paid" | "told";
  ref_hash: `0x${string}` | null;
  ref_nonce: number | null;
  ref_at: number | null;
  side: "buy" | "sell" | "withdraw";
  token: string;
  symbol: string;
  decimals: number;
  route: string;
  status: "new" | "sent" | "done" | "failed";
  hash: `0x${string}` | null;
  nonce: number | null;
  /** CORE paid (buy, fee included), received (sell, before the fee) or sent (withdraw), in wei. */
  core: string;
  tokens: string;
  fee: string;
  fee_state: "" | "due" | "sent";
  message_id: number | null;
  created_at: number;
}

/** Shown to people as it is. */
export class TradeError extends Error {}

/** Trading is on once WALLET_SECRET is set (32 characters or more). Without it the bot works exactly as before. */
export const tradeOn = (env: Env): boolean => (env.WALLET_SECRET?.trim().length ?? 0) >= 32;
const secretOf = (env: Env) => env.WALLET_SECRET!.trim();

const CHECK_KEY = `0x${"00".repeat(32)}` as const;
/** Stops new wallets when WALLET_SECRET is not the one the saved wallets use. */
async function checkSecret(db: D1Database, env: Env): Promise<void> {
  const have = await getMeta(db, "trade:check");
  if (!have) {
    await db.prepare("INSERT OR IGNORE INTO meta (key, value, ts) VALUES ('trade:check', ?, ?)").bind(encryptKey(secretOf(env), CHECK_KEY, "check"), Date.now()).run();
    return checkSecret(db, env);
  }
  try {
    decryptKey(secretOf(env), have.value, "check");
  } catch {
    console.log("trade: WALLET_SECRET is not the one the wallets were saved with");
    throw new TradeError("Trading is paused for a moment. Your wallet and coins are safe. Please try again later.");
  }
}

/** One wallet of a person: number `n`, or the one they trade with now. Null when it doesn't exist. */
export async function getUser(db: D1Database, id: number | string, n?: number): Promise<TradeUser | null> {
  const me = String(id);
  const first = await db.prepare("SELECT * FROM trade_users WHERE user_id = ?").bind(me).first<TradeUser>();
  if (!first) return null;
  const want = n ?? (await db.prepare("SELECT n FROM trade_active WHERE user_id = ?").bind(me).first<{n: number}>())?.n ?? 1;
  if (want === 1) return {...first, n: 1};
  const more = await db.prepare("SELECT address, enc FROM trade_wallets WHERE user_id = ? AND n = ?").bind(me, want).first<Pick<TradeUser, "address" | "enc">>();
  return more ? {...first, ...more, n: want} : null;
}

/** All wallets of a person, in order. */
export async function walletsOf(db: D1Database, id: number | string): Promise<{n: number; address: `0x${string}`}[]> {
  return (await db.prepare("SELECT 1 AS n, address FROM trade_users WHERE user_id = ?1 UNION ALL SELECT n, address FROM trade_wallets WHERE user_id = ?1 ORDER BY n").bind(String(id)).all<{n: number; address: `0x${string}`}>()).results ?? [];
}

/** The lowest free numbers: a deleted wallet leaves a gap, and numbers never go past MAX_WALLETS. */
export function nextNumbers(taken: number[], count: number): number[] {
  return Array.from({length: MAX_WALLETS}, (_, i) => i + 1).filter((n) => !taken.includes(n)).slice(0, count);
}

/** Makes wallet number `n`, only when it is the next one. The number is on the button, so a tap that comes twice makes one wallet. */
export async function addWallet(db: D1Database, env: Env, id: number, n: number, now = Date.now()): Promise<boolean> {
  if (n > MAX_WALLETS || n !== nextNumbers((await walletsOf(db, id)).map((w) => w.n), 1)[0]) return false;
  return saveWallet(db, env, id, n, generatePrivateKey(), now);
}

/** Makes the wallets that are missing to have `total`. Gives how many were made. */
export async function addWallets(db: D1Database, env: Env, id: number, total: number, now = Date.now()): Promise<number> {
  const have = (await walletsOf(db, id)).map((w) => w.n);
  const want = Math.min(total, MAX_WALLETS);
  if (have.length >= want) return 0;
  await checkSecret(db, env);
  const rows = nextNumbers(have, want - have.length).map((n) => {
    const key = generatePrivateKey();
    const address = privateKeyToAccount(key).address;
    return db.prepare("INSERT OR IGNORE INTO trade_wallets (user_id, n, address, enc, created_at) VALUES (?, ?, ?, ?, ?)").bind(String(id), n, address, encryptKey(secretOf(env), key, address), now);
  });
  // A second tap at the same time finds the numbers taken and changes nothing.
  return (await db.batch(rows)).reduce((a, r) => a + (r.meta?.changes ?? 0), 0);
}

/** A key and address for a wallet that is saved together with something else. */
export async function freshWallet(db: D1Database, env: Env): Promise<{address: `0x${string}`; enc: string}> {
  await checkSecret(db, env);
  const key = generatePrivateKey();
  const address = privateKeyToAccount(key).address;
  return {address, enc: encryptKey(secretOf(env), key, address)};
}

async function saveWallet(db: D1Database, env: Env, id: number, n: number, key: `0x${string}`, now: number): Promise<boolean> {
  await checkSecret(db, env);
  const address = privateKeyToAccount(key).address;
  const r = await db.prepare("INSERT OR IGNORE INTO trade_wallets (user_id, n, address, enc, created_at) VALUES (?, ?, ?, ?, ?)").bind(String(id), n, address, encryptKey(secretOf(env), key, address), now).run();
  return (r.meta?.changes ?? 0) > 0;
}

/** "0x…" or 64 letters and digits, as wallets show it. Null when it isn't a private key. Never log what goes in here. */
export function readKey(text: string): `0x${string}` | null {
  const m = /^(?:0x)?([0-9a-f]{64})$/i.exec(text.trim());
  if (!m) return null;
  const key = `0x${m[1].toLowerCase()}` as const;
  try {
    privateKeyToAccount(key);
    return key;
  } catch {
    return null; // zero, or past the end of the curve
  }
}

/** Adds a wallet the person already has. It is saved the same way as one made here: encrypted, tied to its address. */
export async function importWallet(db: D1Database, env: Env, id: number, key: `0x${string}`, now = Date.now()): Promise<{state: "added" | "have" | "full"; n: number}> {
  const address = privateKeyToAccount(key).address.toLowerCase();
  // A second try only when another tap took the number in between.
  for (let i = 0; i < 2; i++) {
    const all = await walletsOf(db, id);
    const have = all.find((w) => w.address.toLowerCase() === address);
    if (have) return {state: "have", n: have.n};
    if (all.length >= MAX_WALLETS) break;
    const n = nextNumbers(all.map((w) => w.n), 1)[0];
    if (await saveWallet(db, env, id, n, key, now)) return {state: "added", n};
  }
  return {state: "full", n: 0};
}

/** Trades with this wallet from now on. */
export const useWallet = (db: D1Database, id: number, n: number) => db.prepare("INSERT OR REPLACE INTO trade_active (user_id, n) VALUES (?, ?)").bind(String(id), n).run();

/** The wallet the person trades with, made on first use. Two taps at once still give one wallet. */
export async function userWallet(db: D1Database, env: Env, id: number, now = Date.now()): Promise<TradeUser> {
  // A choice that points nowhere can't lock anybody out: there is always a wallet 1.
  const have = (await getUser(db, id)) ?? (await getUser(db, id, 1));
  if (have) return have;
  await checkSecret(db, env);
  const key = generatePrivateKey();
  const address = privateKeyToAccount(key).address;
  await db.prepare("INSERT OR IGNORE INTO trade_users (user_id, address, enc, created_at) VALUES (?, ?, ?, ?)").bind(String(id), address, encryptKey(secretOf(env), key, address), now).run();
  return (await getUser(db, id, 1))!;
}

export function walletKey(env: Env, u: TradeUser): `0x${string}` {
  try {
    return decryptKey(secretOf(env), u.enc, u.address);
  } catch {
    throw new TradeError("Your wallet can't be opened right now. Your coins are safe on the chain. Please tell the Roadster team.");
  }
}

/* ---------- what the person is typing next ---------- */

export type Pending =
  | {t: "ca"}
  // The private key of a wallet to import. Only the question is saved, never the answer.
  | {t: "key"}
  | {t: "amount" | "slippage"; state: string}
  // w: the wallet the CORE leaves from. Missing = wallet 1 (asked before there were more).
  // token: what is sent. Missing = CORE. k: on the "Yes" button, so an older question can't send a newer one.
  | {t: "wtoken"; w?: number}
  | {t: "to"; amt?: string; token?: string; w?: number}
  | {t: "wamount"; token?: string; w?: number}
  | {t: "wok"; to: string; amount: string; amt?: string; token?: string; w?: number; k?: string}
  // My fleet (fleet.ts). token "" = CORE.
  | {t: "fleetca"; side: "b" | "s"}
  | {t: "fleetamt" | "fleetslip" | "fleeteach"; state: string}
  /** `from`: to distribute from that wallet, not to withdraw. */
  | {t: "fleetcoin"; from?: number}
  | {t: "fleetto"; token: string}
  | {t: "fleetsend"; token: string; to: string}
  | {t: "fleetshare"; from: number; token?: string}
  // Auto buy (auto.ts).
  | {t: "autoamt" | "autoeach" | "autoslip"};

const PENDING_MS = 10 * 60_000;
export const setPending = (db: D1Database, id: number, p: Pending, now = Date.now()) => setMeta(db, `tp:${id}`, JSON.stringify(p), now);
export const clearPending = (db: D1Database, id: number) => db.prepare("DELETE FROM meta WHERE key = ?").bind(`tp:${id}`).run();
export async function getPending(db: D1Database, id: number, now = Date.now()): Promise<Pending | null> {
  const row = await getMeta(db, `tp:${id}`);
  return row && now - row.ts < PENDING_MS ? (JSON.parse(row.value) as Pending) : null;
}

/* ---------- profit ---------- */

export interface Position {
  token: string;
  symbol: string;
  decimals: number;
  /** Tokens bought here and not yet sold, and what they cost. */
  tokens: bigint;
  cost: bigint;
  spent: bigint;
  received: bigint;
  realized: bigint;
}

/** Average-cost profit from the finished trades of one token, oldest first. */
export function position(trades: Pick<Trade, "side" | "token" | "symbol" | "decimals" | "core" | "tokens" | "fee">[]): Position | null {
  if (!trades.some((t) => t.side !== "withdraw")) return null;
  const p: Position = {token: trades[0].token, symbol: trades[0].symbol, decimals: trades[0].decimals, tokens: 0n, cost: 0n, spent: 0n, received: 0n, realized: 0n};
  for (const t of trades) {
    const core = BigInt(t.core);
    const n = BigInt(t.tokens);
    if (t.side === "buy") {
      p.tokens += n;
      p.cost += core;
      p.spent += core;
    } else if (t.side === "sell") {
      const got = core - BigInt(t.fee);
      p.received += got;
      // Tokens that came from outside have no known cost, so they give no profit number.
      const known = n > p.tokens ? p.tokens : n;
      if (known > 0n) {
        const cost = (p.cost * known) / p.tokens;
        p.realized += (got * known) / n - cost;
        p.tokens -= known;
        p.cost -= cost;
      }
    } else if (p.tokens > 0n) {
      // Sent out: no profit or loss, they just aren't here any more.
      const gone = n > p.tokens ? p.tokens : n;
      const cost = (p.cost * gone) / p.tokens;
      p.tokens -= gone;
      p.cost -= cost;
    }
  }
  return p;
}

export async function positionOf(db: D1Database, user: string, w: number, token: string): Promise<Position | null> {
  return position((await db.prepare("SELECT * FROM trades WHERE user_id = ? AND w = ? AND token = ? AND status = 'done' ORDER BY id").bind(user, w, token.toLowerCase()).all<Trade>()).results ?? []);
}

/** Tokens a wallet may hold: those the person traded here first, then every memeko token (for wallets with a life before the bot). */
export async function maybeHeld(db: D1Database, user: string): Promise<string[]> {
  const known = (await db.prepare("SELECT address FROM tokens WHERE memeko = 1 ORDER BY updated_at DESC LIMIT 400").all<{address: string}>()).results ?? [];
  return [...new Set([...(await tradedTokens(db, user)), ...known.map((t) => t.address)])];
}

/** Tokens the person traded here, newest first. From any of their wallets: they can send tokens from one to another. */
export async function tradedTokens(db: D1Database, user: string): Promise<string[]> {
  return ((await db.prepare("SELECT token, MAX(id) AS n FROM trades WHERE user_id = ? AND status = 'done' AND token <> '' GROUP BY token ORDER BY n DESC LIMIT 40").bind(user).all<{token: string}>()).results ?? []).map((r) => r.token);
}
