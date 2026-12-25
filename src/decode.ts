// Turns raw logs into buys and sells. Pure: no network, so it's fully tested.
import {decodeEventLog, type Hex} from "viem";
import {curveAbi, swapCakeV3Abi, swapV2Abi, swapV3Abi, swapVeloAbi, TOPIC, WCORE} from "./chain";

export interface RawLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string | bigint | number;
  transactionHash: string;
  logIndex: string | bigint | number;
}

export interface Trade {
  /** txHash:logIndex, unique per event. */
  key: string;
  tx: string;
  block: number;
  token: string;
  isBuy: boolean;
  tokenAmount: bigint;
  quote: string;
  quoteAmount: bigint;
  /** Who got the tokens (curve), or null = use the transaction sender (DEX). */
  trader: string | null;
  source: "curve" | "dex";
  pool: string;
  /** Curve only: CORE raised and tokens sold after this trade (gives the exact price and bonding %). */
  realEth?: bigint;
  sold?: bigint;
}

export interface PoolInfo {
  token0: string;
  token1: string;
}

export interface Launch {
  token: string;
  creator: string;
  vault: string;
  virtualEth: bigint;
  virtualToken: bigint;
  target: bigint;
  block: number;
}

const num = (v: string | bigint | number) => Number(typeof v === "string" ? BigInt(v) : v);
const lc = (s: string) => s.toLowerCase();
const abs = (v: bigint) => (v < 0n ? -v : v);

function decode<T>(abi: readonly unknown[], log: RawLog): T | null {
  try {
    return decodeEventLog({abi: abi as never, data: log.data as Hex, topics: log.topics as [Hex, ...Hex[]]}).args as T;
  } catch {
    return null;
  }
}

export function decodeLaunch(log: RawLog): Launch | null {
  if (lc(log.topics[0] ?? "") !== TOPIC.launched) return null;
  const a = decode<{token: string; creator: string; vault: string; virtualEthReserve: bigint; virtualTokenReserve: bigint; graduationEthTarget: bigint}>(curveAbi, log);
  if (!a) return null;
  return {token: lc(a.token), creator: lc(a.creator), vault: lc(a.vault), virtualEth: a.virtualEthReserve, virtualToken: a.virtualTokenReserve, target: a.graduationEthTarget, block: num(log.blockNumber)};
}

export function decodeGraduated(log: RawLog): {token: string; pair: string} | null {
  if (lc(log.topics[0] ?? "") !== TOPIC.graduated) return null;
  const a = decode<{token: string; pair: string}>(curveAbi, log);
  return a ? {token: lc(a.token), pair: lc(a.pair)} : null;
}

/** A memeko bonding-curve trade. Always paid in CORE. Buy = everything the buyer paid; sell = what the seller got. */
export function decodeCurveTrade(log: RawLog): Trade | null {
  const topic = lc(log.topics[0] ?? "");
  if (topic !== TOPIC.bought && topic !== TOPIC.sold) return null;
  const a = decode<{token: string; buyer?: string; seller?: string; ethIn?: bigint; tokensOut?: bigint; tokensIn?: bigint; ethOut?: bigint; realEthReserve: bigint; tokensSold: bigint}>(curveAbi, log);
  if (!a) return null;
  const isBuy = topic === TOPIC.bought;
  return {
    key: `${lc(log.transactionHash)}:${num(log.logIndex)}`,
    tx: lc(log.transactionHash),
    block: num(log.blockNumber),
    token: lc(a.token),
    isBuy,
    tokenAmount: (isBuy ? a.tokensOut : a.tokensIn)!,
    quote: WCORE,
    quoteAmount: (isBuy ? a.ethIn : a.ethOut)!,
    trader: lc((isBuy ? a.buyer : a.seller)!),
    source: "curve",
    pool: lc(log.address),
    realEth: a.realEthReserve,
    sold: a.tokensSold,
  };
}

/** Amounts that went INTO the pool for token0 and token1 (negative = came out). */
export function poolDeltas(log: RawLog): [bigint, bigint] | null {
  const t0 = lc(log.topics[0] ?? "");
  if (t0 === TOPIC.swapV2 || t0 === TOPIC.swapVelo) {
    const a = decode<{amount0In: bigint; amount1In: bigint; amount0Out: bigint; amount1Out: bigint}>(
      t0 === TOPIC.swapV2 ? swapV2Abi : swapVeloAbi,
      log,
    );
    return a ? [a.amount0In - a.amount0Out, a.amount1In - a.amount1Out] : null;
  }
  if (t0 === TOPIC.swapV3 || t0 === TOPIC.swapCakeV3) {
    const a = decode<{amount0: bigint; amount1: bigint}>(t0 === TOPIC.swapV3 ? swapV3Abi : swapCakeV3Abi, log);
    return a ? [a.amount0, a.amount1] : null;
  }
  return null;
}

/**
 * A DEX swap seen from one watched token's side. A buy = the token came out of the pool
 * and the other coin went in. Returns null when it's not a clean buy or sell of `token`.
 */
export function decodePoolTrade(log: RawLog, pool: PoolInfo, token: string): Trade | null {
  const d = poolDeltas(log);
  if (!d) return null;
  token = lc(token);
  const isT0 = lc(pool.token0) === token;
  if (!isT0 && lc(pool.token1) !== token) return null;
  const tokenIn = isT0 ? d[0] : d[1];
  const quoteIn = isT0 ? d[1] : d[0];
  if (tokenIn === 0n || quoteIn === 0n) return null;
  // Both in or both out can't be a swap of these two coins.
  if (tokenIn < 0n === quoteIn < 0n) return null;
  return {
    key: `${lc(log.transactionHash)}:${num(log.logIndex)}`,
    tx: lc(log.transactionHash),
    block: num(log.blockNumber),
    token,
    isBuy: tokenIn < 0n,
    tokenAmount: abs(tokenIn),
    quote: lc(isT0 ? pool.token1 : pool.token0),
    quoteAmount: abs(quoteIn),
    trader: null,
    source: "dex",
    pool: lc(log.address),
  };
}

/** Whole units as a JS number (fine for display). */
export function units(v: bigint, decimals: number): number {
  if (decimals <= 0) return Number(v);
  const base = 10n ** BigInt(decimals);
  return Number(v / base) + Number(v % base) / Number(base);
}
