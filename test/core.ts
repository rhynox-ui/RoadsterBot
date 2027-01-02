// A tiny Core chain and a private chat for the trading tests.
import assert from "node:assert/strict";
import {decodeFunctionData, encodeAbiParameters, keccak256, pad, parseEther, parseTransaction, recoverTransactionAddress} from "viem";
import {handleUpdate} from "../src/bot";
import {TOPIC} from "../src/chain";
import {curveTradeAbi, tokenAbi} from "../src/trade/engine";
import type {Trade} from "../src/trade/store";
import {env, fakeClient, fakeTelegram, memoryD1, mockFetch} from "./helpers";

export const TOKEN = "0x9bef3427e345dede701f75d3255e8e329df7e7fe";
export const CURVE = "0x8692374f762a228f14c9d8fe83cbfc25262ac0b1";
export const LINK = `https://www.memeko.fun/token/${TOKEN}/`;
export const USER = 42;
export const ADMIN = 7;
export const GROUP = "-100500";
export const E18 = 10n ** 18n;
export const SECRET = "a long random text for the tests only 123456";

/** A tiny Core: one memeko token at 1000 tokens per CORE with a 1% curve fee. Real signed transactions are read and applied. */
export function fakeCore(o: {revert?: boolean; hold?: boolean; maxBuy?: bigint; mute?: boolean; /** The price moves with every trade, and a trade below its minimum is turned down. */ moves?: boolean} = {}) {
  const base = fakeClient({tokens: {[TOKEN]: {name: "Roadster", symbol: "ROADSTER", decimals: 18, supply: 10n ** 27n}}, curves: [TOKEN]}).client;
  const s = {...o, core: new Map<string, bigint>(), tokens: new Map<string, bigint>(), allowed: new Map<string, bigint>(), nonce: new Map<string, number>(), receipts: new Map<string, any>(), sent: [] as any[], broken: new Set<string>(), others: new Map<string, {name: string; symbol: string; decimals: number; has: Map<string, bigint>}>(), moved: [] as {token: string; to: string; block: number; nft?: boolean}[], head: 30_000_000, asked: [] as [number, number][], widest: Infinity, gas: 200_000n, x: 100_000n * E18, y: 100_000_000n * E18, reverted: 0, outside: [] as (() => void)[]};
  const lc = (x: string) => x.toLowerCase();
  const add = (m: Map<string, bigint>, a: string, v: bigint) => m.set(lc(a), (m.get(lc(a)) ?? 0n) + v);
  const buyOut = (v: bigint) => (o.moves ? (s.y * v * 99n) / ((s.x + v) * 100n) : v * 990n);
  const sellOut = (n: bigint) => (o.moves ? (s.x * n * 99n) / ((s.y + n) * 100n) : (n * 99n) / 100_000n);
  const topic = (a: string) => pad(lc(a) as `0x${string}`);
  const data = (...v: bigint[]) => encodeAbiParameters(v.map(() => ({type: "uint256"})), v);
  /** Would this trade end below its minimum? */
  const tooLow = (d: any, value: bigint) => {
    const f = decodeFunctionData({abi: curveTradeAbi, data: d});
    return f.functionName === "buy" ? buyOut(value) < f.args[1] : f.functionName === "sell" && sellOut(f.args[1]) < f.args[2];
  };
  const client = {
    ...base,
    getBalance: async ({address}: any) => s.core.get(lc(address)) ?? 0n,
    getGasPrice: async () => 60n * 10n ** 9n,
    getTransactionCount: async ({address}: any) => s.nonce.get(lc(address)) ?? 0,
    estimateGas: async ({to, data, value}: any) => {
      if (o.moves && data && lc(to) === CURVE && tooLow(data, value)) throw new Error("execution reverted: slippage");
      return s.gas;
    },
    getBlockNumber: async () => BigInt(s.head),
    // Every Transfer to the wallets asked about.
    request: async ({method, params: [q]}: any) => {
      assert.equal(method, "eth_getLogs");
      const [from, to] = [parseInt(q.fromBlock, 16), parseInt(q.toBlock, 16)];
      s.asked.push([from, to]);
      if (to - from > s.widest) throw new Error("block range too large");
      return s.moved.filter((m) => m.block >= from && m.block <= to && q.topics[2].includes(topic(m.to))).map((m) => ({address: m.token, topics: [q.topics[0], topic(CURVE), topic(m.to), ...(m.nft ? [topic(CURVE)] : [])]}));
    },
    getTransactionReceipt: async ({hash}: any) => {
      const r = s.receipts.get(hash);
      if (!r || s.hold) throw new Error("not found");
      return r;
    },
    readContract: async (q: any) => {
      if (q.functionName === "previewBuy") return [buyOut(q.args[1]), 0n, 0n, 0n, 0n];
      if (q.functionName === "previewSell") return [sellOut(q.args[1]), 0n, 0n];
      if (q.functionName === "balanceOf" && s.others.has(lc(q.address))) return s.others.get(lc(q.address))!.has.get(lc(q.args[0])) ?? 0n;
      if (q.functionName === "balanceOf") return s.tokens.get(lc(q.args[0])) ?? 0n;
      if (q.functionName === "allowance") return s.allowed.get(lc(q.args[0])) ?? 0n;
      if (q.functionName === "totalSupply") {
        if (lc(q.address) === TOKEN) return 1n;
        throw new Error("no code");
      }
      const r = await base.readContract(q);
      if (q.functionName === "curves" && s.maxBuy) r[6] = s.maxBuy;
      return r;
    },
    multicall: async (q: any) => {
      const r = await base.multicall(q);
      const known = (c: any, i: number) => (c.functionName === "balanceOf" ? {status: "success", result: lc(c.address) === TOKEN ? (s.tokens.get(lc(c.args[0])) ?? 0n) : 0n} : r[i]);
      const all = q.contracts.map((c: any, i: number) => {
        const t = s.others.get(lc(c.address));
        if (!t) return known(c, i);
        const v = c.functionName === "balanceOf" ? (t.has.get(lc(c.args[0])) ?? 0n) : c.functionName === "totalSupply" ? E18 : (t as any)[c.functionName];
        return v === undefined ? {status: "failure"} : {status: "success", result: v};
      });
      // Like viem: without failures allowed it gives the plain values.
      return q.allowFailure === false ? all.map((x: any) => x.result) : all;
    },
    sendRawTransaction: async ({serializedTransaction: raw}: any) => {
      const tx = parseTransaction(raw);
      const from = lc(await recoverTransactionAddress({serializedTransaction: raw}));
      assert.equal(tx.chainId, 1116);
      assert.equal(tx.nonce, s.nonce.get(from) ?? 0, "nonces in order");
      s.nonce.set(from, (tx.nonce ?? 0) + 1);
      s.sent.push({...tx, from});
      const hash = keccak256(raw);
      const logs: any[] = [];
      if (lc(tx.to!) === CURVE) s.outside.shift()?.(); // somebody else trades first
      const low = o.moves && lc(tx.to!) === CURVE && tooLow(tx.data, tx.value ?? 0n);
      if (low) s.reverted++;
      const fail = low || (o.revert || s.broken.has(from)) && tx.data;
      if (!fail) {
        add(s.core, from, -(tx.value ?? 0n));
        add(s.core, tx.to!, tx.value ?? 0n);
        if (lc(tx.to!) === CURVE) {
          const f = decodeFunctionData({abi: curveTradeAbi, data: tx.data!});
          if (f.functionName === "buy") {
            const n = buyOut(tx.value!);
            assert.ok(f.args[1] > 0n && f.args[1] <= n, "a real minimum");
            add(s.tokens, from, n);
            if (o.moves) [s.x, s.y] = [s.x + tx.value!, s.y - n];
            logs.push({address: TOKEN, topics: [TOPIC.transfer, topic(CURVE), topic(from)], data: data(n)}, {address: CURVE, topics: [TOPIC.bought, topic(TOKEN), topic(from)], data: data(tx.value!, n, 0n, 0n, 0n, 0n, 0n, 0n)});
          } else if (f.functionName === "sell") {
            const n = f.args[1];
            assert.ok((s.allowed.get(from) ?? 0n) >= n, "approved first");
            const got = sellOut(n);
            add(s.tokens, from, -n);
            add(s.core, from, got);
            if (o.moves) [s.x, s.y] = [s.x - got, s.y + n];
            s.allowed.set(from, 0n);
            logs.push({address: TOKEN, topics: [TOPIC.transfer, topic(from), topic(CURVE)], data: data(n)}, {address: CURVE, topics: [TOPIC.sold, topic(TOKEN), topic(from)], data: data(n, got, 0n, 0n, 0n, 0n, 0n, 0n)});
          }
        } else if (s.others.has(lc(tx.to!))) {
          const f = decodeFunctionData({abi: tokenAbi, data: tx.data!});
          const {has} = s.others.get(lc(tx.to!))!;
          assert.equal(f.functionName, "transfer");
          const [to, n] = f.args as [string, bigint];
          add(has, from, -n);
          add(has, to, n);
          logs.push({address: tx.to, topics: [TOPIC.transfer, topic(from), topic(to)], data: data(n)});
        } else if (lc(tx.to!) === TOKEN) {
          const f = decodeFunctionData({abi: tokenAbi, data: tx.data!});
          if (f.functionName === "approve") s.allowed.set(from, f.args[1]);
          if (f.functionName === "transfer" && !o.mute) {
            assert.ok((s.tokens.get(from) ?? 0n) >= f.args[1]);
            add(s.tokens, from, -f.args[1]);
            add(s.tokens, f.args[0], f.args[1]);
            logs.push({address: TOKEN, topics: [TOPIC.transfer, topic(from), topic(f.args[0])], data: data(f.args[1])});
          }
        }
      }
      s.receipts.set(hash, {status: fail ? "reverted" : "success", logs});
      return hash;
    },
  };
  return {client, s};
}

export function setup(o: Parameters<typeof fakeCore>[0] & {off?: boolean; fail?: (m: string, b: any) => any} = {}) {
  const db = memoryD1();
  const core = fakeCore(o);
  const {tg, calls} = fakeTelegram({admins: [ADMIN], fail: o.fail});
  const d = {env: {...env(db), ...(o.off ? {} : {WALLET_SECRET: SECRET})}, db, tg, client: core.client} as any;
  const web = mockFetch({});
  let n = 0;
  const say = (text: string, from = USER) => handleUpdate(d, {message: {message_id: ++n, chat: {id: from, type: "private"}, from: {id: from}, text}});
  const tap = (data: string, extra: any = {}) => handleUpdate(d, {callback_query: {id: `q${++n}`, from: {id: USER}, data, message: {message_id: 9, chat: {id: USER, type: "private"}, photo: [1]}, ...extra}});
  const wallet = async (id = USER) => (await db.prepare("SELECT address FROM trade_users WHERE user_id = ?").bind(String(id)).first<{address: string}>())?.address.toLowerCase();
  const texts = () => calls.filter((c) => c.method !== "answerCallbackQuery").map((c) => String(c.body.text ?? c.body.caption ?? ""));
  /** Taps the newest "Yes, send it". */
  const yes = () => tap(/t:wok:[0-9a-f]{8}/.exec(JSON.stringify(calls.filter((c) => /t:wok/.test(JSON.stringify(c.body))).at(-1)!.body))![0]);
  const fund = async (v: string) => {
    await say("/trade");
    core.s.core.set((await wallet())!, parseEther(v));
  };
  return {d, db, calls, s: core.s, say, tap, yes, wallet, texts, fund, web, trades: async () => (await db.prepare("SELECT * FROM trades ORDER BY id").all<Trade>()).results};
}
export const st = (side: "b" | "s", amt: string, slip = 500, w = 1) => ({token: TOKEN, side, amt, slip, w});

