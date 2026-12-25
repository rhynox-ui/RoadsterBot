// Holder counts for memeko tokens, counted from the token's own transfers since launch (no outside service).
import {decodeEventLog, type Hex, type PublicClient} from "viem";
import {DEAD, erc20Abi, TOPIC, ZERO} from "./chain";
import {getMeta, setMeta} from "./db";
import type {RawLog} from "./decode";
import type {TokenRow} from "./market";

/** Blocks per request (about 8 hours of Core). */
const CHUNK = 10_000;
/** Above this many wallets we stop counting (one database row holds them all). */
const MAX_WALLETS = 15_000;
const lc = (s: string) => s.toLowerCase();

interface State {
  /** Last block counted. */
  to: number;
  bal: Record<string, string>;
  over?: boolean;
}

export function applyTransfers(bal: Record<string, string>, logs: Pick<RawLog, "data" | "topics">[]) {
  const add = (a: string, v: bigint) => {
    if (a === ZERO) return;
    const n = BigInt(bal[a] ?? "0") + v;
    if (n === 0n) delete bal[a];
    else bal[a] = n.toString();
  };
  for (const l of logs) {
    let a: {from: string; to: string; value: bigint};
    try {
      a = decodeEventLog({abi: erc20Abi, eventName: "Transfer", data: l.data as Hex, topics: l.topics as [Hex, ...Hex[]]}).args;
    } catch {
      continue;
    }
    add(lc(a.from), -a.value);
    add(lc(a.to), a.value);
  }
}

/** People only: the curve, the pool, the fee vault, the token itself and burned tokens don't count. */
export function countHolders(bal: Record<string, string>, skip: (string | null | undefined)[]): number {
  const no = new Set([ZERO, DEAD, ...skip.filter(Boolean).map((s) => lc(s!))]);
  return Object.entries(bal).filter(([a, v]) => !no.has(a) && !v.startsWith("-")).length;
}

/** Counts on from where it stopped, at most `maxChunks` requests. */
async function advance(db: D1Database, client: PublicClient, tok: Pick<TokenRow, "address" | "launch_block">, upTo: number, maxChunks: number): Promise<State | null> {
  if (!tok.launch_block) return null;
  const key = `h:${tok.address}`;
  const row = await getMeta(db, key);
  const s: State = row ? JSON.parse(row.value) : {to: tok.launch_block - 1, bal: {}};
  const start = s.to;
  for (let i = 0; i < maxChunks && s.to < upTo && !s.over; i++) {
    const from = s.to + 1;
    const to = Math.min(upTo, from + CHUNK - 1);
    const logs = (await client.request({
      method: "eth_getLogs",
      params: [{address: [tok.address as Hex], topics: [[TOPIC.transfer as Hex]], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}`}],
    } as never)) as RawLog[];
    applyTransfers(s.bal, logs);
    s.to = to;
    if (Object.keys(s.bal).length > MAX_WALLETS) {
      s.over = true;
      s.bal = {};
    }
  }
  // ts = the last block counted (a huge number once we stop), so the oldest is easy to find.
  if (!row || s.to !== start || s.over) await setMeta(db, key, JSON.stringify(s), s.over ? Number.MAX_SAFE_INTEGER : s.to);
  return s;
}

/** Holders at this block, or null while the count is still catching up. */
export async function memekoHolders(db: D1Database, client: PublicClient, tok: TokenRow, block: number, curve: string): Promise<number | null> {
  const s = await advance(db, client, tok, block, 2).catch(() => null);
  if (!s || s.over || s.to < block) return null;
  return countHolders(s.bal, [curve, tok.address, tok.pair, tok.vault]);
}

/** Cron: moves the count that is furthest behind forward (watched tokens and tokens that had an alert). */
export async function syncHolders(db: D1Database, client: PublicClient, head: number, maxChunks = 8): Promise<void> {
  // 1) A watched token that has no count yet.
  let tok = await db
    .prepare("SELECT t.address, t.launch_block FROM tokens t JOIN watches w ON w.token = t.address LEFT JOIN meta m ON m.key = 'h:' || t.address WHERE t.launch_block IS NOT NULL AND m.key IS NULL LIMIT 1")
    .first<Pick<TokenRow, "address" | "launch_block">>();
  // 2) Otherwise the one furthest behind.
  tok ??= await db
    .prepare("SELECT t.address, t.launch_block FROM meta m JOIN tokens t ON m.key = 'h:' || t.address WHERE m.key LIKE 'h:%' AND m.ts < ? ORDER BY m.ts LIMIT 1")
    .bind(head - CHUNK)
    .first<Pick<TokenRow, "address" | "launch_block">>();
  if (tok) await advance(db, client, tok, head, maxChunks);
}
