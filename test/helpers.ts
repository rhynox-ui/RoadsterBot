// Test helpers: an in-memory D1 (node:sqlite), a fake chain client and a fake Telegram.
import {readFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {encodeAbiParameters, encodeEventTopics, type Abi} from "viem";
import {curveAbi} from "../src/chain";
import type {RawLog} from "../src/decode";
import type {Env} from "../src/env";
import {Telegram} from "../src/telegram";

export function memoryD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0002_more_filters.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0003_filters.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0004_raids.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../migrations/0005_group_tools.sql", import.meta.url), "utf8"));
  const stmt = (sql: string, args: unknown[] = []): any => ({
    bind: (...a: unknown[]) => stmt(sql, a),
    async first<T>() {
      return (db.prepare(sql).get(...(args as never[])) as T) ?? null;
    },
    async all<T>() {
      return {results: db.prepare(sql).all(...(args as never[])) as T[]};
    },
    async run() {
      const r = db.prepare(sql).run(...(args as never[]));
      return {meta: {changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid)}};
    },
  });
  return {prepare: (sql: string) => stmt(sql), batch: async (s: any[]) => { const out = []; for (const x of s) out.push(await x.run()); return out; }, exec: async (s: string) => db.exec(s)} as unknown as D1Database;
}

export const env = (db: D1Database): Env => ({
  DB: db,
  TELEGRAM_BOT_TOKEN: "test",
  TELEGRAM_WEBHOOK_SECRET: "secret",
  CURVE: "0x8692374f762a228f14c9d8fe83cbfc25262ac0b1",
  START_BLOCK: "100",
  MEMEKO_SITE: "https://www.memeko.fun",
});

export interface Sent {
  method: string;
  body: any;
}

/** Fake Telegram: records every call; `admins` are admin user ids. */
export function fakeTelegram(opts: {admins?: number[]; fail?: (m: string, b: any) => any} = {}) {
  const calls: Sent[] = [];
  const f = (async (url: string, init: any) => {
    const method = String(url).split("/").pop()!;
    const body = init.body instanceof FormData ? Object.fromEntries(init.body as never) : JSON.parse(init.body);
    calls.push({method, body});
    const failed = opts.fail?.(method, body);
    if (failed) return new Response(JSON.stringify(failed));
    let result: unknown = true;
    if (method === "getMe") result = {username: "RoadsterBuyBot"};
    if (method === "getChatMember") result = {status: (opts.admins ?? []).includes(body.user_id) ? "administrator" : "member"};
    if (method === "getChat") result = {id: body.chat_id, title: "Roadster", type: "supergroup", permissions: {can_send_messages: true, can_send_photos: true}};
    if (method === "getChatAdministrators") result = (opts.admins ?? []).map((id) => ({user: {id}, status: "administrator"}));
    if (method.startsWith("send")) result = {message_id: calls.length + 100, ...(method === "sendPhoto" ? {photo: [{file_id: `photo${calls.length}`}]} : {})};
    return new Response(JSON.stringify({ok: true, result}));
  }) as unknown as typeof fetch;
  return {tg: new Telegram("test", f), calls};
}

export interface FakeToken {
  name: string;
  symbol: string;
  decimals: number;
  supply: bigint;
}

/** Fake viem client with the calls the bot uses. */
export function fakeClient(o: {tokens?: Record<string, FakeToken>; pools?: Record<string, [string, string]>; /** memeko tokens (curve numbers as in CURVE_ROW). */ curves?: string[]; graduated?: string[]; pairs?: Record<string, string>; logs?: RawLog[]; head?: number; from?: string; coreUsd?: number}) {
  const tokens = Object.fromEntries(Object.entries(o.tokens ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const pools = Object.fromEntries(Object.entries(o.pools ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const state = {head: o.head ?? 1000, logs: o.logs ?? [], getLogsCalls: [] as any[]};
  const client: any = {
    async getBlockNumber() {
      return BigInt(state.head);
    },
    async multicall({contracts}: any) {
      return contracts.map((c: any) => {
        const a = c.address.toLowerCase();
        const t = tokens[a];
        const p = pools[a];
        if (c.functionName === "getPair") return {status: "success", result: o.pairs?.[`${a}:${c.args[0].toLowerCase()}:${c.args[1].toLowerCase()}`] ?? "0x0000000000000000000000000000000000000000"};
        const v =
          c.functionName === "name" ? t?.name : c.functionName === "symbol" ? t?.symbol : c.functionName === "decimals" ? t?.decimals : c.functionName === "totalSupply" ? t?.supply : c.functionName === "token0" ? p?.[0] : c.functionName === "token1" ? p?.[1] : undefined;
        return v === undefined ? {status: "failure", error: new Error("revert")} : {status: "success", result: v};
      });
    },
    async readContract({functionName, args}: any) {
      if (functionName === "curves") {
        const a = args[0].toLowerCase();
        const on = (o.curves ?? []).map((x) => x.toLowerCase()).includes(a);
        const n = (v: bigint) => (on ? v : 0n);
        return [n(CURVE_ROW.virtualEth), n(CURVE_ROW.virtualToken), 0n, 0n, 0n, n(CURVE_ROW.target), 0n, 0, 0, 100, 0, 0, (o.graduated ?? []).map((x) => x.toLowerCase()).includes(a), VAULT, VAULT, 0n];
      }
      if (functionName === "getReserves") return [10n ** 18n, BigInt(Math.round((o.coreUsd ?? 0.5) * 1e6)), 0]; // 1 WCORE, x USDT (6 decimals)
      throw new Error("no");
    },
    async request({method, params}: any) {
      if (method !== "eth_getLogs") throw new Error(method);
      const q = params[0];
      state.getLogsCalls.push(q);
      const from = parseInt(q.fromBlock, 16);
      const to = parseInt(q.toBlock, 16);
      const addrs = q.address.map((a: string) => a.toLowerCase());
      const topics = q.topics[0];
      return state.logs.filter((l) => {
        const b = Number(BigInt(l.blockNumber));
        return b >= from && b <= to && addrs.includes(l.address.toLowerCase()) && topics.includes(l.topics[0]);
      });
    },
    async getTransaction() {
      return {from: o.from ?? "0x1111111111111111111111111111111111111111"};
    },
  };
  return {client, state};
}

let idx = 0;
export function makeLog(abi: Abi, eventName: string, args: Record<string, unknown>, address: string, block: number, tx?: string): RawLog {
  const ev = (abi as any[]).find((e) => e.type === "event" && e.name === eventName);
  const topics = encodeEventTopics({abi, eventName, args} as never) as string[];
  const nonIndexed = ev.inputs.filter((i: any) => !i.indexed);
  const data = encodeAbiParameters(nonIndexed, nonIndexed.map((i: any) => args[i.name]));
  idx++;
  return {
    address,
    topics,
    data,
    blockNumber: `0x${block.toString(16)}`,
    transactionHash: tx ?? `0x${idx.toString(16).padStart(64, "0")}`,
    logIndex: `0x${(idx % 50).toString(16)}`,
  };
}

const E18 = 10n ** 18n;
export const VAULT = "0x7777777777777777777777777777777777777777";
/** With 4,250 CORE raised: price 0.00001 CORE and 42.5% bonding. */
export const CURVE_ROW = {virtualEth: 5750n * E18, virtualToken: 10n ** 9n * E18, target: 10_000n * E18};

/** A memeko curve buy or sell as the real contract writes it. Amounts in whole CORE and tokens. */
export function curveLog(o: {token: string; who: string; isBuy?: boolean; core: bigint; tokens?: bigint; block: number; curve: string; tx?: string}): RawLog {
  const isBuy = o.isBuy ?? true;
  const tokens = (o.tokens ?? 1_000_000n) * E18;
  const rest = {platformFee: o.core * E18 / 100n, tax: 0n, buybackEth: 0n, tokensBurned: 0n, realEthReserve: 4250n * E18, tokensSold: 0n};
  return isBuy
    ? makeLog(curveAbi as never, "TokensPurchased", {token: o.token, buyer: o.who, ethIn: o.core * E18, tokensOut: tokens, ...rest}, o.curve, o.block, o.tx)
    : makeLog(curveAbi as never, "TokensSold", {token: o.token, seller: o.who, tokensIn: tokens, ethOut: o.core * E18, ...rest}, o.curve, o.block, o.tx);
}

/** Replaces global fetch for memeko / GeckoTerminal calls. */
export function mockFetch(routes: Record<string, unknown>) {
  const orig = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (url: string) => {
    seen.push(String(url));
    for (const [k, v] of Object.entries(routes)) if (String(url).includes(k)) return new Response(JSON.stringify(v));
    return new Response("{}", {status: 404});
  }) as typeof fetch;
  return {restore: () => (globalThis.fetch = orig), seen};
}
