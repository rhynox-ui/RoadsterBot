// Buying, selling and sending with a person's own bot wallet. A trade is only made when that person taps a button.
// Routes: memeko's curve before graduation, then the best price from the Core exchanges below.
import {encodeFunctionData, keccak256, parseAbi, toEventSelector, type PublicClient} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import {CHAIN_ID, TOPIC, USDC, USDT, WCORE} from "../chain";
import {releaseLock, takeLock} from "../db";
import type {Env} from "../env";
import {coreUsd, memekoCurve} from "../market";
import {getUser, TradeError, walletKey, type Trade, type TradeUser} from "./store";

type Hex = `0x${string}`;
export const BPS = 10_000n;
/** CORE that stays in the wallet on a buy, for network fees. */
export const GAS_RESERVE = 10n ** 17n;
/** The bot fee goes here (the Roadster dev wallet). */
export const FEE_WALLET = "0xf07becc2401a646fff10d10b969ef18b03582e88";
const FEE_CAP_USD = 60;
/** Part of the bot fee for whoever brought the trader. */
export const REF_PERCENT = 20n;
/** Smaller shares (a trade under 1 CORE) aren't worth their network fee. */
const REF_MIN = 2n * 10n ** 15n;
/** A trade without an answer from the chain after this long is over. */
export const LOST_MS = 5 * 60_000;

/** ShadowSwap uses its own wrapped CORE. */
export const SHADOW_WCORE = "0x191e94fa59739e188dce837f7f6978d84727ad01";
/** Core exchanges (Uniswap v2 style). Each was checked on the chain: a practice swap gives exactly the quoted amount. */
export const ROUTERS: readonly {address: Hex; name: string; wcore: Hex}[] = [
  {address: "0xf4579cd34c84ed8f10c11fd4a6ed51f4ac016b25", name: "ArcherSwap", wcore: WCORE},
  {address: "0x74f56a7560ef0c72cf6d677e3f5f51c2d579ff15", name: "ArcherSwap", wcore: WCORE},
  {address: "0xbb5e1777a331ed93e07cf043363e48d320eb96c4", name: "IceCreamSwap", wcore: WCORE},
  {address: "0xcced48e6fe655e5f28e8c4e56514276ba8b34c09", name: "ShadowSwap", wcore: SHADOW_WCORE},
  {address: "0xc885c4a8b112b8a165338566421c685024ec44f9", name: "OpenEx", wcore: WCORE},
  {address: "0x42a0f91973536f85b06b310fa9c70215784f35a1", name: "LFGSwap", wcore: WCORE},
  {address: "0x9b3336186a38e1b6c21955d112dbb0343ee061ee", name: "SushiSwap", wcore: WCORE},
];

export const curveTradeAbi = parseAbi([
  "function buy(address token, uint256 minTokensOut) payable",
  "function sell(address token, uint256 tokensIn, uint256 minCoreOut)",
  "function previewBuy(address token, uint256 coreIn) view returns (uint256 out, uint256 fee, uint256 tax, uint256 buyback, uint256 burned)",
  "function previewSell(address token, uint256 tokensIn) view returns (uint256 out, uint256 fee, uint256 tax)",
]);
export const routerAbi = parseAbi([
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)",
  "function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable",
  "function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
]);
/** memeko tokens that trade against BOW, NEKO or USDT live on a second curve that only takes that token. */
export const PAIR_CURVE = "0x92c4a50e742044530146c92c3b0ee7284c24bf5a";
/** RoadsterPairSwap: CORE → pair token → token and back, in one transaction. Deployed from the admin page; until then pairs have no market here. */
export const PAIR_SWAP = "0xfb7fb7fd25d25eecfa1d7396d266823832e3fc7b";
export const pairCurveAbi = parseAbi([
  "function curves(address) view returns (uint256 virtualEth, uint256 virtualToken, uint256 realEth, uint256 tokensSold, uint256 tokensBurned, uint256 target, uint256 maxBuy, uint16 buyTaxBps, uint16 sellTaxBps, uint16 platformFeeBps, uint16 buybackBps, uint16 dividendsBps, bool graduated, address creator, address vault, uint256 curveSupply, address asset)",
]);
export const pairSwapAbi = parseAbi([
  "function buy(address token, uint256 minTokensOut, uint256 deadline) payable returns (uint256)",
  "function sell(address token, uint256 amount, uint256 minCoreOut, uint256 deadline) returns (uint256)",
  "function quoteBuy(address token, uint256 coreIn) view returns (uint256)",
  "function quoteSell(address token, uint256 amount) view returns (uint256)",
  "event PairTrade(address indexed user, address indexed token, bool buy, uint256 core, uint256 tokens)",
]);
export const PAIR_TRADE = toEventSelector(pairSwapAbi[4]);
export const tokenAbi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
]);

export interface TradeDeps {
  env: Env;
  db: D1Database;
  client: PublicClient;
  now?: number;
}

export interface Quote {
  venue: "curve" | "dex" | "pair";
  name: string;
  /** Contract to call; for a sell it is also the one that may take the tokens. */
  to: Hex;
  path: Hex[];
  out: bigint;
  /** How much worse than the current price this size is, 0–1. */
  impact: number;
  /** memeko lets one buy take at most this many tokens. */
  max?: bigint;
  /** The token's own tax in hundredths of a percent, already taken off `out`. */
  tax: number;
}

const impactOf = (out: bigint, tiny: bigint, parts: bigint) => (tiny > 0n ? Math.max(0, 1 - Number(out) / Number(tiny * parts)) : 0);

/** The contract said no, or isn't there yet: no price. Without an answer from the network there is no "no": that stops the trade. */
const noPrice = (e: {walk?: (f: (x: any) => boolean) => any}) => {
  if (e.walk?.((x) => x?.name === "ContractFunctionRevertedError" || x?.name === "ContractFunctionZeroDataError")) return 0n;
  throw e;
};
/** The price of a memeko pair token, or null when it isn't one or nothing can trade it yet. */
async function pairQuote(d: Pick<TradeDeps, "client">, side: "buy" | "sell", t: Hex, amountIn: bigint, parts: bigint): Promise<Quote | null> {
  const c = await d.client.readContract({address: PAIR_CURVE, abi: pairCurveAbi, functionName: "curves", args: [t]});
  if (!c[16] || BigInt(c[16]) === 0n) return null;
  const ask = (n: bigint) => d.client.readContract({address: PAIR_SWAP, abi: pairSwapAbi, functionName: side === "buy" ? "quoteBuy" : "quoteSell", args: [t, n]}).catch(noPrice);
  const [out, tiny] = await Promise.all([ask(amountIn), ask(amountIn / parts)]);
  if (out <= 0n) return null;
  return {venue: "pair", name: c[12] ? "ArcherSwap" : "memeko curve", to: PAIR_SWAP, path: [], tax: Number(side === "buy" ? c[7] : c[8]), out, impact: impactOf(out, tiny, parts), ...(side === "buy" && !c[12] && c[6] > 0n ? {max: c[6]} : {})};
}

/** A memeko pair token while RoadsterPairSwap isn't on Core: it has a market, only the bot can't reach it yet. */
export async function pairOff(d: Pick<TradeDeps, "client">, token: string): Promise<boolean> {
  const c = await d.client.readContract({address: PAIR_CURVE, abi: pairCurveAbi, functionName: "curves", args: [token as Hex]}).catch(() => null);
  if (!c?.[16] || BigInt(c[16]) === 0n) return false;
  return d.client.getCode({address: PAIR_SWAP}).then((code) => (code ?? "0x") === "0x", () => false);
}
export const PAIR_OFF = "This token trades against BOW, NEKO or USDT on memeko. Trading those with CORE isn't switched on here yet.";
export const noMarket = async (d: Pick<TradeDeps, "client">, token: string) => new TradeError((await pairOff(d, token)) ? `${PAIR_OFF} Nothing was spent.` : "I found no market for this token on Core.");

/** The best price for this size, or null when the token has no market. `only`: just this market, when it was already approved. */
export async function quote(d: Pick<TradeDeps, "env" | "client">, side: "buy" | "sell", token: string, amountIn: bigint, only?: Hex): Promise<Quote | null> {
  if (amountIn <= 0n) return null;
  const t = token.toLowerCase() as Hex;
  // Smaller parts show the price before this trade moves it.
  const parts = amountIn > 10n ** 9n ? 1000n : 1n;
  const curve = await memekoCurve(d.env, d.client, t);
  const tax = curve ? (side === "buy" ? curve.buyTax : curve.sellTax) : 0;
  if (curve && !curve.graduated) {
    const to = d.env.CURVE as Hex;
    const ask = (n: bigint) =>
      side === "buy"
        ? d.client.readContract({address: to, abi: curveTradeAbi, functionName: "previewBuy", args: [t, n]})
        : d.client.readContract({address: to, abi: curveTradeAbi, functionName: "previewSell", args: [t, n]});
    const [full, tiny] = await Promise.all([ask(amountIn), ask(amountIn / parts)]);
    if (full[0] <= 0n) return null;
    return {venue: "curve", name: "memeko curve", to, path: [], tax, out: full[0], impact: impactOf(full[0], tiny[0], parts), ...(side === "buy" && curve.maxBuy > 0n ? {max: curve.maxBuy} : {})};
  }
  const pair = curve || (only && only.toLowerCase() !== PAIR_SWAP) ? null : await pairQuote(d, side, t, amountIn, parts);
  if (only?.toLowerCase() === PAIR_SWAP) return pair;
  const asks = ROUTERS.filter((r) => !only || r.address.toLowerCase() === only.toLowerCase()).flatMap((r) =>
    [[r.wcore, t], [r.wcore, USDT, t], [r.wcore, USDC, t]]
      .filter((p) => new Set(p).size === p.length)
      .map((p) => ({r, path: (side === "buy" ? p : [...p].reverse()) as Hex[]})),
  );
  const res = await d.client.multicall({
    contracts: asks.flatMap(({r, path}) => [amountIn, amountIn / parts].map((n) => ({address: r.address, abi: routerAbi, functionName: "getAmountsOut" as const, args: [n, path] as const}))),
    allowFailure: true,
  });
  let best: Quote | null = null;
  let top = 0n;
  asks.forEach(({r, path}, i) => {
    const [full, tiny] = [res[i * 2], res[i * 2 + 1]].map((x) => (x.status === "success" ? ((x.result as readonly bigint[]).at(-1) ?? 0n) : 0n));
    if (full > top) {
      top = full;
      best = {venue: "dex", name: r.name, to: r.address, path, tax, out: (full * BigInt(10_000 - tax)) / BPS, impact: impactOf(full, tiny, parts)};
    }
  });
  return pair && (!best || pair.out >= (best as Quote).out) ? pair : best;
}

/** Fee in hundredths of a percent: 100 = 1%. Never above 5%. */
export function feeBps(env: Env): bigint {
  const v = env.TRADE_FEE_BPS?.trim() ? Number(env.TRADE_FEE_BPS) : 100;
  return BigInt(Number.isFinite(v) ? Math.min(500, Math.max(0, Math.floor(v))) : 100);
}

export async function feeOn(d: TradeDeps, core: bigint): Promise<bigint> {
  const fee = (core * feeBps(d.env)) / BPS;
  const usd = fee > 0n ? await coreUsd(d.db, d.client).catch(() => null) : null;
  if (!usd) return fee;
  const cap = BigInt(Math.floor((FEE_CAP_USD / usd) * 1e6)) * 10n ** 12n;
  return fee > cap ? cap : fee;
}

/** What went wrong, in plain words. */
export function plainError(e: unknown): string {
  if (e instanceof TradeError) return e.message;
  const err = e as {walk?: (f: (x: any) => boolean) => any; details?: string; shortMessage?: string; message?: string};
  const data = String(err?.walk?.((x) => typeof x?.data === "string")?.data ?? "");
  const text = `${err?.details ?? ""} ${err?.shortMessage ?? ""} ${err?.message ?? ""}`;
  if (data.startsWith("0x62133983")) return "That is more than memeko allows in one buy. Pick a smaller amount.";
  if (/insufficient funds|exceeds the balance|insufficient balance/i.test(text)) return "Not enough CORE for this and the network fee.";
  if (/revert|INSUFFICIENT_OUTPUT|slippage/i.test(text)) return "The price moved, or this token takes a tax. Tap Refresh, or pick a higher slippage, and try again.";
  return "The Core network didn't answer. Nothing was spent. Please try again.";
}

const lockName = (user: string) => `trade:${user}`;
/** One trade at a time per person. */
export async function withLock<T>(db: D1Database, user: string, run: () => Promise<T>, busy: () => T | Promise<T>, ttlMs = 90_000): Promise<T> {
  if (!(await takeLock(db, lockName(user), ttlMs))) return busy();
  try {
    return await run();
  } finally {
    await releaseLock(db, lockName(user)).catch(() => undefined);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function gasPriceNow(client: PublicClient) {
  return ((await client.getGasPrice()) * 11n) / 10n;
}

/** Signs first and gives the hash before anything is sent, so a trade is always on record. */
export async function sign(d: TradeDeps, u: TradeUser, tx: {to: Hex; data?: Hex; value?: bigint}, minNonce = 0, tries = 1, exact?: number, maxGas?: bigint, lead = 0): Promise<{raw: Hex; hash: Hex; nonce: number}> {
  const account = privateKeyToAccount(walletKey(d.env, u));
  let gas = 0n;
  for (let i = 1; ; i++) {
    try {
      gas = await d.client.estimateGas({account: u.address, to: tx.to, data: tx.data, value: tx.value ?? 0n});
      break;
    } catch (e) {
      // Right after an approval some Core nodes are a block behind.
      if (i >= tries) throw e;
      await sleep(1500);
    }
  }
  if (maxGas && gas > maxGas) throw new TradeError("This token asks for a very high network fee to be sent, as scam tokens do. Nothing was sent.");
  const [count, price] = await Promise.all([d.client.getTransactionCount({address: u.address, blockTag: "pending"}), gasPriceNow(d.client)]);
  const gasPrice = (price * BigInt(100 + lead)) / 100n;
  const nonce = exact ?? Math.max(count, minNonce);
  const raw = await account.signTransaction({type: "legacy", chainId: CHAIN_ID, nonce, gasPrice, gas: tx.data ? (gas * 13n) / 10n : gas, to: tx.to, data: tx.data, value: tx.value ?? 0n});
  return {raw, hash: keccak256(raw), nonce};
}

/** False only when the network surely refused it. */
export async function broadcast(client: PublicClient, raw: Hex): Promise<boolean> {
  try {
    await client.sendRawTransaction({serializedTransaction: raw});
    return true;
  } catch (e) {
    const text = `${(e as {details?: string}).details ?? ""} ${(e as Error).message}`;
    if (/insufficient funds|nonce too low|underpriced|intrinsic gas|invalid sender/i.test(text)) return false;
    return true; // no clear answer: it may be on its way, so the chain decides
  }
}

export async function receipt(client: PublicClient, hash: Hex, ms: number) {
  const end = Date.now() + ms;
  for (;;) {
    const r = await client.getTransactionReceipt({hash}).catch(() => null);
    if (r || Date.now() >= end) return r;
    await sleep(1000);
  }
}

export const balances = async (client: PublicClient, address: Hex, token?: string) => {
  const [core, tokens] = await Promise.all([
    client.getBalance({address}),
    token ? client.readContract({address: token as Hex, abi: tokenAbi, functionName: "balanceOf", args: [address]}) : 0n,
  ]);
  return {core, tokens};
};

const minOut = (out: bigint, slippage: number) => (out * (BPS - BigInt(slippage))) / BPS;

/** Puts a trade on record before it is sent. */
async function record(d: TradeDeps, req: string, u: TradeUser, t: Pick<Trade, "side" | "token" | "symbol" | "decimals" | "route" | "core" | "tokens" | "fee">, tx: {hash: Hex; nonce: number}, messageId: number | null): Promise<Trade> {
  const r = await d.db
    .prepare("UPDATE trades SET side = ?, token = ?, symbol = ?, decimals = ?, route = ?, core = ?, tokens = ?, fee = ?, status = 'sent', hash = ?, nonce = ?, message_id = ? WHERE req = ? AND status = 'new'")
    .bind(t.side, t.token.toLowerCase(), t.symbol, t.decimals, t.route, t.core, t.tokens, t.fee, tx.hash, tx.nonce, messageId, req)
    .run();
  if (!(r.meta?.changes ?? 0)) throw new TradeError("This took too long. Nothing was traded. Please try again.");
  return (await d.db.prepare("SELECT * FROM trades WHERE req = ?").bind(req).first<Trade>())!;
}

/** Marks a tap as taken. Telegram can deliver the same tap twice; only the first one counts. */
export async function claimTap(d: TradeDeps, req: string, user: string, w: number, side: Trade["side"], job = ""): Promise<boolean> {
  const r = await d.db.prepare("INSERT OR IGNORE INTO trades (req, user_id, w, side, job, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(req, user, w, side, job, d.now ?? Date.now()).run();
  return (r.meta?.changes ?? 0) > 0;
}

export const openTrade = (db: D1Database, user: string) => db.prepare("SELECT * FROM trades WHERE user_id = ? AND status = 'sent' LIMIT 1").bind(user).first<Trade>();

export interface Order {
  req: string;
  side: "buy" | "sell";
  token: string;
  symbol: string;
  decimals: number;
  /** CORE to spend in all (buy) or tokens to sell. */
  amount: bigint;
  slippage: number;
  messageId: number | null;
  /** 1, 2, 3: see MEV protection. */
  attempt?: number;
  /** The least it may give, whatever the price is by now. */
  least?: bigint;
  /** The same object for every try of one tap; the first try writes the least into it. */
  agreed?: {least?: bigint};
  /** Pays this many percent more gas. In a block the highest goes first, so this puts wallets in order. */
  lead?: number;
  /** Goes out only after this: the wallet before it in the same order. */
  after?: Promise<unknown>;
}

/* ---------- MEV protection ----------
 * Core has no private way to send a transaction: everyone can see one while it waits. What a bot can take from it is
 * the room between the price now and the least the trade accepts. So that room starts small, whatever the slippage
 * setting is, and only opens when the network turned the trade down. Every try starts from a new price.
 */
export const TRIES = 3;
const FIRST_ROOM = 100;
/** The slippage of a try: 1% at first, then what the person set, so at most one network fee is spent on being careful. */
export const roomOf = (slippage: number, attempt: number) => (attempt === 1 ? Math.min(slippage, FIRST_ROOM) : slippage);

/** The network surely didn't take it, so the same trade may be sent again. */
class Refused extends TradeError {}
/** True when nothing went out and a new price may help. */
export const mayRetry = (e: unknown) => !(e instanceof TradeError) || e instanceof Refused;
/** True when the chain has the transaction and turned it down: it can't happen any more. */
export const wasReverted = async (client: PublicClient, hash: string | null | undefined) => !!hash && (await client.getTransactionReceipt({hash: hash as Hex}).catch(() => null))?.status === "reverted";

/** Everything a trade needs before its price is asked. */
export interface Ready {
  /** CORE that goes to the market (buy) or tokens (sell). */
  amount: bigint;
  fee: bigint;
  nonce: number;
  tries: number;
  /** The market that may take the tokens (sell). */
  market?: Hex;
}

/** Checks the wallet, and for a sell allows the market to take exactly these tokens. Moves no price. */
export async function getReady(d: TradeDeps, u: TradeUser, o: Order, to?: Hex): Promise<Ready> {
  if (o.amount <= 0n) throw new TradeError("Pick an amount first.");
  const token = o.token.toLowerCase() as Hex;
  const have = await balances(d.client, u.address, token);
  if (o.side === "buy") {
    if (have.core < o.amount + GAS_RESERVE) throw new TradeError("Not enough CORE in your wallet. Leave about 0.1 CORE for network fees.");
    const fee = await feeOn(d, o.amount);
    return {amount: o.amount - fee, fee, nonce: 0, tries: 1};
  }
  if (have.tokens < o.amount) throw new TradeError("You don't hold that many tokens.");
  const market = to ?? (await quote(d, "sell", token, o.amount))?.to;
  if (!market) throw await noMarket(d, o.token);
  const allowed = await d.client.readContract({address: token, abi: tokenAbi, functionName: "allowance", args: [u.address, market]});
  if (allowed >= o.amount) return {amount: o.amount, fee: 0n, nonce: 0, tries: 1, market};
  // Only this amount, never "unlimited".
  const a = await sign(d, u, {to: token, data: encodeFunctionData({abi: tokenAbi, functionName: "approve", args: [market, o.amount]})});
  if (!(await broadcast(d.client, a.raw))) throw new TradeError("Not enough CORE for the network fee. Add about 0.1 CORE.");
  const r = await receipt(d.client, a.hash, 15_000);
  if (r?.status !== "success") throw new TradeError("The approval didn't go through in time. Nothing was sold. Please try again.");
  return {amount: o.amount, fee: 0n, nonce: a.nonce + 1, tries: 5, market};
}

/**
 * What each amount gives when they trade one after another on the same market: the first moves the price for the
 * second, and so on. Null when that can't be read; then they have to go one at a time.
 */
export async function quoteInOrder(d: Pick<TradeDeps, "env" | "client">, side: "buy" | "sell", token: string, amounts: bigint[], only?: Hex): Promise<Quote[] | null> {
  const t = token.toLowerCase() as Hex;
  const sums = amounts.map((_, i) => amounts.slice(0, i + 1).reduce((a, b) => a + b, 0n));
  const q = await quote(d, side, t, sums.at(-1)!, only).catch(() => null);
  if (!q || amounts.length < 2) return q && [q];
  const totals = await Promise.all(
    sums.slice(0, -1).map(async (n) => {
      if (q.venue === "pair") return d.client.readContract({address: q.to, abi: pairSwapAbi, functionName: side === "buy" ? "quoteBuy" : "quoteSell", args: [t, n]});
      if (q.venue === "curve") return (await d.client.readContract({address: q.to, abi: curveTradeAbi, functionName: side === "buy" ? "previewBuy" : "previewSell", args: [t, n]}))[0];
      const r = await d.client.readContract({address: q.to, abi: routerAbi, functionName: "getAmountsOut", args: [n, q.path]});
      return (r.at(-1)! * BigInt(10_000 - q.tax)) / BPS;
    }),
  ).catch(() => null);
  if (!totals) return null;
  const all = [...totals, q.out];
  const out = all.map((v, i) => ({...q, out: v - (all[i - 1] ?? 0n)}));
  return out.every((x) => x.out > 0n) ? out : null;
}

/** Signs and sends a trade at this price. */
export async function place(d: TradeDeps, u: TradeUser, o: Order, r: Ready, q: Quote): Promise<Trade> {
  const token = o.token.toLowerCase() as Hex;
  const buy = o.side === "buy";
  if (buy && q.max && q.out > q.max) throw new TradeError("That is more than memeko allows in one buy. Pick a smaller amount.");
  const least = o.least ?? 0n;
  if (q.out < least) throw new TradeError("The price moved too much since you chose this, so I stopped. Nothing was traded. Check the price and try again.");
  const tight = minOut(q.out, roomOf(o.slippage, o.attempt ?? 1));
  const min = tight > least ? tight : least;
  // A trade that is held back and sent later is worth nothing to anyone.
  const deadline = BigInt(Math.floor((d.now ?? Date.now()) / 1000) + 120);
  const tx = buy
    ? {
        to: q.to,
        value: r.amount,
        data:
          q.venue === "curve"
            ? encodeFunctionData({abi: curveTradeAbi, functionName: "buy", args: [token, min]})
            : q.venue === "pair"
            ? encodeFunctionData({abi: pairSwapAbi, functionName: "buy", args: [token, min, deadline]})
            : encodeFunctionData({abi: routerAbi, functionName: "swapExactETHForTokensSupportingFeeOnTransferTokens", args: [min, q.path, u.address, deadline]}),
      }
    : {
        to: q.to,
        data:
          q.venue === "curve"
            ? encodeFunctionData({abi: curveTradeAbi, functionName: "sell", args: [token, r.amount, min]})
            : q.venue === "pair"
            ? encodeFunctionData({abi: pairSwapAbi, functionName: "sell", args: [token, r.amount, min, deadline]})
            : encodeFunctionData({abi: routerAbi, functionName: "swapExactTokensForETHSupportingFeeOnTransferTokens", args: [r.amount, min, q.path, u.address, deadline]}),
      };
  const row = {side: o.side, token, symbol: o.symbol, decimals: o.decimals, route: q.name, core: buy ? String(r.amount) : "0", tokens: buy ? "0" : String(r.amount), fee: String(r.fee)};
  const signed = await sign(d, u, tx, r.nonce, r.tries, undefined, undefined, o.lead);
  const t = await record(d, o.req, u, row, signed, o.messageId);
  await o.after;
  if (!(await broadcast(d.client, signed.raw))) {
    await fail(d.db, t.id);
    throw new Refused("The network refused this trade. Nothing was traded. Please try again.");
  }
  return t;
}

/** Sends one buy or sell. The result comes from settle(), which reads what the chain says really happened. */
export async function trade(d: TradeDeps, u: TradeUser, o: Order): Promise<Trade> {
  const r = await getReady(d, u, o);
  const q = await quote(d, o.side, o.token, r.amount, r.market);
  if (!q) throw await noMarket(d, o.token);
  // Later tries may not end below what the person agreed to at the first one.
  if (o.agreed) o.agreed.least ??= minOut(q.out, o.slippage);
  return place(d, u, {...o, least: o.agreed?.least ?? o.least}, r, q);
}

/** CORE that can be sent out, after the network fee. */
export async function maxSend(d: TradeDeps, u: TradeUser): Promise<bigint> {
  const [core, price] = await Promise.all([d.client.getBalance({address: u.address}), gasPriceNow(d.client)]);
  const left = core - price * 60_000n;
  return left > 0n ? left : 0n;
}

/** `minNonce`: when this wallet has just sent something the network may not count yet. */
export async function withdraw(d: TradeDeps, u: TradeUser, o: {req: string; to: string; amount: bigint; messageId: number | null}, minNonce = 0): Promise<Trade> {
  if (o.amount <= 0n || o.amount > (await maxSend(d, u))) throw new TradeError("Not enough CORE for this and the network fee.");
  const signed = await sign(d, u, {to: o.to as Hex, value: o.amount}, minNonce);
  const t = await record(d, o.req, u, {side: "withdraw", token: "", symbol: "CORE", decimals: 18, route: o.to, core: String(o.amount), tokens: "0", fee: "0"}, signed, o.messageId);
  if (!(await broadcast(d.client, signed.raw))) {
    await fail(d.db, t.id);
    throw new TradeError("The network refused this. Nothing was sent. Please try again.");
  }
  return t;
}

/** What one token transfer may cost at most, so nobody is left with a question they can't finish. */
export const transferGas = async (client: PublicClient) => (await gasPriceNow(client)) * 250_000n;

/** A token's own code decides what sending it costs. Real tokens stay far below this. */
const MAX_TRANSFER_GAS = 3_000_000n;
export async function withdrawToken(d: TradeDeps, u: TradeUser, o: {req: string; to: string; token: string; symbol: string; decimals: number; amount: bigint; messageId: number | null}, minNonce = 0): Promise<Trade> {
  const token = o.token.toLowerCase() as Hex;
  const [have, gas] = await Promise.all([balances(d.client, u.address, token), transferGas(d.client)]);
  if (o.amount <= 0n || o.amount > have.tokens) throw new TradeError("You don't hold that many tokens.");
  if (have.core < gas) throw new TradeError("This wallet needs a little CORE for the network fee. Add about 0.1 CORE and try again.");
  const signed = await sign(d, u, {to: token, data: encodeFunctionData({abi: tokenAbi, functionName: "transfer", args: [o.to as Hex, o.amount]})}, minNonce, 1, undefined, MAX_TRANSFER_GAS).catch((e) => {
    if (e instanceof TradeError) throw e;
    if (/revert/i.test(`${(e as {details?: string}).details ?? ""} ${(e as Error).message}`)) throw new TradeError("This token didn't allow the transfer. Nothing was sent.");
    throw e;
  });
  const t = await record(d, o.req, u, {side: "withdraw", token, symbol: o.symbol, decimals: o.decimals, route: o.to, core: "0", tokens: String(o.amount), fee: "0"}, signed, o.messageId);
  if (!(await broadcast(d.client, signed.raw))) {
    await fail(d.db, t.id);
    throw new TradeError("The network refused this. Nothing was sent. Please try again.");
  }
  return t;
}

export const fail = async (db: D1Database, id: number) => ((await db.prepare("UPDATE trades SET status = 'failed' WHERE id = ? AND status = 'sent'").bind(id).run()).meta?.changes ?? 0) > 0;

/** WCORE unwrapped to CORE: Withdrawal(address,uint256). */
const UNWRAP = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
type Log = {address: string; topics: readonly string[]; data: string};
const word = (data: string, i: number) => BigInt(`0x${data.slice(2 + i * 64, 2 + (i + 1) * 64) || "0"}`);
const is = (topic: string | undefined, address: string) => topic?.slice(26).toLowerCase() === address.slice(2).toLowerCase();

/** What the trade really gave, read from its own receipt. */
export function readResult(t: Pick<Trade, "side" | "token" | "core">, wallet: string, curve: string, logs: readonly Log[]): {tokens: bigint; core: bigint} {
  let tokens = 0n;
  let core = 0n;
  let fromCurve: bigint | null = null;
  for (const l of logs) {
    const a = l.address.toLowerCase();
    if (a === t.token && l.topics[0] === TOPIC.transfer) {
      if (is(l.topics[2], wallet)) tokens += word(l.data, 0);
      if (is(l.topics[1], wallet)) tokens -= word(l.data, 0);
    }
    if (a === curve.toLowerCase() && is(l.topics[2], wallet)) {
      if (l.topics[0] === TOPIC.bought) fromCurve = word(l.data, 0);
      if (l.topics[0] === TOPIC.sold) fromCurve = word(l.data, 1);
    }
    // The pair helper says itself how much CORE was spent or paid out.
    if (a === PAIR_SWAP && l.topics[0] === PAIR_TRADE && is(l.topics[1], wallet)) fromCurve = word(l.data, 1);
    if ((a === WCORE || a === SHADOW_WCORE) && l.topics[0] === UNWRAP) core += word(l.data, 0);
  }
  if (t.side === "buy") return {tokens: tokens > 0n ? tokens : 0n, core: fromCurve ?? BigInt(t.core)};
  return {tokens: tokens < 0n ? -tokens : 0n, core: fromCurve ?? core};
}

export type Outcome = "done" | "failed" | "waiting";

/**
 * Finishes a trade from what the chain says. Safe to run many times and from two places at once: only the run that
 * moves it from "sent" to "done" writes the numbers, and the fee is tried once, never twice.
 */
export async function settle(d: TradeDeps, t: Trade, waitMs: number): Promise<{state: Outcome; mine: boolean; trade: Trade}> {
  const again = async (state: Outcome, mine: boolean) => ({state, mine, trade: (await d.db.prepare("SELECT * FROM trades WHERE id = ?").bind(t.id).first<Trade>()) ?? t});
  const r = await receipt(d.client, t.hash!, waitMs);
  if (!r) {
    if ((d.now ?? Date.now()) - t.created_at < LOST_MS) return again("waiting", false);
    return again("failed", await fail(d.db, t.id));
  }
  if (r.status !== "success") return again("failed", await fail(d.db, t.id));
  const user = (await getUser(d.db, t.user_id, t.w))!;
  if (t.side === "withdraw") {
    // Some tokens say yes and move nothing: then it wasn't sent.
    const sent = t.token ? readResult({...t, side: "sell"}, user.address, d.env.CURVE, r.logs as unknown as Log[]).tokens : 0n;
    if (t.token && sent <= 0n) return again("failed", await fail(d.db, t.id));
    const u = await d.db.prepare("UPDATE trades SET status = 'done', tokens = ? WHERE id = ? AND status = 'sent'").bind(String(sent), t.id).run();
    return again("done", (u.meta?.changes ?? 0) > 0);
  }
  const got = readResult(t, user.address, d.env.CURVE, r.logs as unknown as Log[]);
  let fee: bigint;
  let core: bigint;
  if (t.side === "buy") {
    // When the curve took less than offered (the last buy before graduation), the fee is smaller too.
    const offered = BigInt(t.core);
    fee = got.core < offered && offered > 0n ? (BigInt(t.fee) * got.core) / offered : BigInt(t.fee);
    core = got.core + fee;
  } else {
    core = got.core;
    fee = await feeOn(d, core);
  }
  const by = (await d.db.prepare("SELECT ref_by FROM trade_refs WHERE user_id = ?").bind(t.user_id).first<{ref_by: string}>())?.ref_by ?? "";
  const part = by ? (fee * REF_PERCENT) / 100n : 0n;
  const share = part >= REF_MIN ? part : 0n;
  const u = await d.db
    .prepare("UPDATE trades SET status = 'done', core = ?, tokens = ?, fee = ?, fee_state = ?, ref_by = ?, ref_fee = ?, ref_state = ? WHERE id = ? AND status = 'sent'")
    .bind(String(core), String(got.tokens), String(fee), fee > 0n ? "due" : "", share ? by : "", String(share), share ? "due" : "", t.id)
    .run();
  return again("done", (u.meta?.changes ?? 0) > 0);
}

/** Pays the bot fee of a finished trade. Marked before sending, so it can't be taken twice. True once the chain has it. */
export async function payFee(d: TradeDeps, t: Trade): Promise<boolean> {
  // The referrer's part goes to them, see payRef.
  const fee = BigInt(t.fee) - BigInt(t.ref_fee);
  if (t.status !== "done" || t.fee_state !== "due" || fee <= 0n) return false;
  const c = await d.db.prepare("UPDATE trades SET fee_state = 'sent' WHERE id = ? AND fee_state = 'due'").bind(t.id).run();
  if (!(c.meta?.changes ?? 0)) return false;
  const user = (await getUser(d.db, t.user_id, t.w))!;
  const s = await sign(d, user, {to: FEE_WALLET, value: fee}, (t.nonce ?? -1) + 1, 3);
  await broadcast(d.client, s.raw);
  return !!(await receipt(d.client, s.hash, 8_000));
}

/**
 * Sends the referrer's part of a finished trade from the trader's wallet to the referrer's wallet 1. Run it under the
 * trader's lock. The hash is saved before sending. If the network lost the transaction it is made again with the same
 * number (nonce), and the chain accepts a number only once, so it can't be paid twice.
 */
export async function payRef(d: TradeDeps, id: number): Promise<void> {
  const t = await d.db.prepare("SELECT * FROM trades WHERE id = ?").bind(id).first<Trade>();
  if (!t || t.status !== "done" || t.fee_state === "due" || (t.ref_state !== "due" && t.ref_state !== "sent")) return;
  const now = d.now ?? Date.now();
  const [from, to] = await Promise.all([getUser(d.db, t.user_id, t.w), getUser(d.db, t.ref_by, 1)]);
  if (!from || !to) return;
  const paid = () => d.db.prepare("UPDATE trades SET ref_state = 'paid' WHERE id = ? AND ref_state = 'sent'").bind(t.id).run();
  let exact: number | undefined;
  if (t.ref_state === "sent") {
    const r = await receipt(d.client, t.ref_hash!, 0);
    if (r?.status === "success") return void (await paid());
    if (!r) {
      if (now - (t.ref_at ?? 0) < LOST_MS) return;
      // Its number is used but there is no receipt: it can't be told what happened, so nothing more is sent.
      if ((await d.client.getTransactionCount({address: from.address, blockTag: "latest"})) > t.ref_nonce!) return;
      exact = t.ref_nonce!;
    }
  }
  const s = await sign(d, from, {to: to.address, value: BigInt(t.ref_fee)}, (t.nonce ?? -1) + 1, 2, exact);
  const save = () => d.db.prepare("UPDATE trades SET ref_state = 'sent', ref_hash = ?, ref_nonce = ?, ref_at = ? WHERE id = ?").bind(s.hash, s.nonce, now, t.id).run();
  // Made again: when it is refused, the first one is still waiting somewhere, so its record stays.
  if (exact !== undefined) return void ((await broadcast(d.client, s.raw)) && (await save()));
  await save();
  if (!(await broadcast(d.client, s.raw))) return void (await d.db.prepare("UPDATE trades SET ref_state = 'due' WHERE id = ? AND ref_hash = ?").bind(t.id, s.hash).run());
  if ((await receipt(d.client, s.hash, 8_000))?.status === "success") await paid();
}
