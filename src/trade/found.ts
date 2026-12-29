// Every token in a wallet, not only those bought here. The chain itself says which tokens were ever sent to it (Transfer
// events), so nothing depends on a price website. What was found is kept, so the next look only reads the new blocks.
import {erc20Abi, TOPIC} from "../chain";
import {tokenAbi} from "./engine";
import type {Deps} from "./screen";
import {maybeHeld, TradeError, tradedTokens, type TradeUser} from "./store";

type Hex = `0x${string}`;
export interface Held {
  token: string;
  symbol: string;
  decimals: number;
  /** In all the wallets asked about, together. */
  n: bigint;
}

/** Blocks read with one question (about a year). Smaller when the network finds that too much. */
const STEP = 10_000_000;
const SMALLEST = 5_000;
/** Read twice, for nodes that are a little behind. */
const OVERLAP = 20;
const lc = (s: string) => s.toLowerCase();
const topicOf = (a: string) => `0x${"0".repeat(24)}${lc(a).slice(2)}` as Hex;
const hex = (n: number) => `0x${n.toString(16)}` as Hex;

/** The tokens sent to these wallets in these blocks: [wallet, token]. */
async function received(d: Deps, ws: string[], from: number, to: number, ms: number): Promise<[string, string][]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const logs = (await Promise.race([
      d.client.request({method: "eth_getLogs", params: [{fromBlock: hex(from), toBlock: hex(to), topics: [TOPIC.transfer, null, ws.map(topicOf)]}]} as never),
      new Promise((_, no) => (timer = setTimeout(() => no(new Error("too slow")), ms))),
    ])) as {address: string; topics: string[]}[];
    // NFTs use the same event with one topic more.
    return logs.filter((l) => l.topics.length === 3).map((l) => [`0x${l.topics[2].slice(-40)}`.toLowerCase(), lc(l.address)]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads what is new since the last look, then goes back in time as far as `budgetMs` allows. The next look goes on from
 * there, so an old wallet with a long history is complete after a few of them.
 */
export async function learnTokens(d: Deps, addresses: string[], budgetMs = 6_000): Promise<void> {
  const end = Date.now() + budgetMs;
  const ws = [...new Set(addresses.map(lc))];
  const [latest, rows] = await Promise.all([d.client.getBlockNumber(), d.db.prepare("SELECT address, low, high FROM wallet_seen WHERE address IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ws)).all<{address: string; low: number; high: number}>()]);
  const head = Number(latest);
  const seen = new Map((rows.results ?? []).map((r) => [r.address, r]));
  // Wallets that were read up to the same blocks go together.
  const groups = new Map<string, {ws: string[]; low: number; high: number}>();
  for (const w of ws) {
    const {low, high} = seen.get(w) ?? {low: head + 1, high: head};
    const g = groups.get(`${low}:${high}`) ?? {ws: [], low, high};
    g.ws.push(w);
    groups.set(`${low}:${high}`, g);
  }
  await Promise.all(
    [...groups.values()].map(async (g) => {
      let step = STEP;
      const read = async (from: number, to: number, low: number, high: number): Promise<boolean> => {
        const left = end - Date.now();
        if (left <= 0) return false;
        try {
          const got = [...new Set((await received(d, g.ws, from, to, left)).map((x) => x.join()))].map((x) => x.split(","));
          await d.db.batch([
            d.db.prepare("INSERT OR IGNORE INTO wallet_tokens (address, token) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)").bind(JSON.stringify(got)),
            d.db.prepare("INSERT OR REPLACE INTO wallet_seen (address, low, high) SELECT value, ?, ? FROM json_each(?)").bind(low, high, JSON.stringify(g.ws)),
          ]);
          return true;
        } catch (e) {
          console.log("found", from, to, String((e as Error)?.message ?? e).slice(0, 120));
          step = Math.floor(step / 8);
          return false;
        }
      };
      while (g.high < head - OVERLAP && step >= SMALLEST && Date.now() < end) {
        const to = Math.min(head, g.high + step);
        const high = to === head ? head - OVERLAP : to;
        if (await read(g.high + 1, to, g.low, high)) g.high = high;
      }
      while (g.low > 0 && step >= SMALLEST && Date.now() < end) {
        const from = Math.max(0, g.low - step);
        if (await read(from, g.low - 1, from, Math.min(g.high, head - OVERLAP))) g.low = from;
      }
    }),
  );
}

/** Tokens nobody asked for often carry a web address as their name, to lure people to a site that empties wallets. */
const LURE = /https?:|www\.|t\.me|\b[a-z0-9-]+\.(com|net|org|io|xyz|app|site|online|live|top|vip|pro|gift|claims?|info|cc)\b|\b(claim|visit|airdrop)\b/i;
export const isLure = (name: string) => LURE.test(name);

/** What these wallets hold now, tokens the person traded first. `look` = also read the chain for new ones. */
export async function tokensOf(d: Deps, u: TradeUser, addresses: string[], look = true): Promise<{held: Held[]; hidden: number}> {
  if (look) await learnTokens(d, addresses).catch((e) => console.log("found", String((e as Error)?.message ?? e).slice(0, 200)));
  const [traded, known, found] = await Promise.all([
    tradedTokens(d.db, u.user_id),
    addresses.length === 1 ? maybeHeld(d.db, u.user_id) : [],
    d.db.prepare("SELECT token, MAX(rowid) AS n FROM wallet_tokens WHERE address IN (SELECT value FROM json_each(?)) GROUP BY token ORDER BY n DESC LIMIT 600").bind(JSON.stringify(addresses.map(lc))).all<{token: string}>(),
  ]);
  const all = [...new Set([...traded, ...(found.results ?? []).map((r) => r.token), ...known])];
  if (!all.length) return {held: [], hidden: 0};
  const r = await d.client.multicall({contracts: all.flatMap((t) => addresses.map((a) => ({address: t as Hex, abi: tokenAbi, functionName: "balanceOf" as const, args: [a as Hex] as const}))), allowFailure: true, batchSize: 32_768});
  if (r.every((x) => x.status !== "success")) throw new TradeError("The Core network didn't answer. Please try again.");
  const w = addresses.length;
  const sum = (i: number) => r.slice(i * w, (i + 1) * w).reduce((a, x) => (x.status === "success" ? a + (x.result as bigint) : a), 0n);
  const has = all.map((t, i) => ({t, n: sum(i)})).filter((x) => x.n > 0n);
  if (!has.length) return {held: [], hidden: 0};
  const info = await d.client.multicall({contracts: has.flatMap(({t}) => (["name", "symbol", "decimals"] as const).map((functionName) => ({address: t as Hex, abi: erc20Abi, functionName}))), allowFailure: true, batchSize: 8192});
  const held: Held[] = [];
  let hidden = 0;
  has.forEach(({t, n}, i) => {
    const [name, symbol, decimals] = info.slice(i * 3, i * 3 + 3).map((x) => (x.status === "success" ? x.result : null));
    if (decimals === null) return; // not a token that can be sent by amount
    if (!traded.includes(t) && (isLure(String(name ?? "")) || isLure(String(symbol ?? "")))) return void hidden++;
    held.push({token: t, symbol: String(symbol ?? "").trim().slice(0, 24) || "TOKEN", decimals: Number(decimals), n});
  });
  return {held, hidden};
}
