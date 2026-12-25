import assert from "node:assert/strict";
import {test} from "node:test";
import {curveAbi, swapV2Abi, swapV3Abi, swapVeloAbi, TOPIC, WCORE} from "../src/chain";
import {decodeCurveTrade, decodeGraduated, decodeLaunch, decodePoolTrade, units} from "../src/decode";
import {curveNumbers} from "../src/market";
import {makeLog} from "./helpers";

const TOKEN = "0x9bef3427e345dede701f75d3255e8e329df7e7fe";
const OTHER = "0x2222222222222222222222222222222222222222";
const USER = "0x3333333333333333333333333333333333333333";
const POOL = "0x4444444444444444444444444444444444444444";
const E18 = 10n ** 18n;

test("event topics match the real signatures", () => {
  assert.equal(TOPIC.swapV2, "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822");
  assert.equal(TOPIC.swapV3, "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67");
});

const hex = (s: string) => BigInt(s).toString(16).padStart(64, "0");
const topicOf = (a: string) => `0x${a.slice(2).padStart(64, "0")}`;

test("a real memeko buy of $ROADSTER (0x4708f1b3…): 895 CORE paid", () => {
  const buyer = "0x3d8dd10fade89961b96515e84db40446eb9911a6";
  const log = {
    address: "0x8692374f762a228f14c9d8fe83cbfc25262ac0b1",
    topics: ["0x495b3364a8059c53c12a9881dab6199ad3c5ccd2315ed1ded892901c065922b3", topicOf(TOKEN), topicOf(buyer)],
    data: `0x${["0x30849ebe16369c0000", "0x36d2716e67a7d368a7d02", "0x7c34c994b3bf0000", "0", "0", "0", "0x47102ccdc0642c22ad9", "0x597c9f6ca7a09b1fae4545"].map(hex).join("")}`,
    blockNumber: 10, transactionHash: "0x4708f1b3a7696f02f2a6f63d84b3cbdbc196b6a8c5c016a00ef3f1b899a1ff53", logIndex: 3,
  };
  const t = decodeCurveTrade(log)!;
  assert.equal(t.isBuy, true);
  assert.equal(t.token, TOKEN);
  assert.equal(t.trader, buyer);
  assert.equal(t.quote, WCORE);
  assert.equal(t.quoteAmount, 895n * E18);
  assert.equal(t.source, "curve");
  assert.equal(Math.floor(units(t.tokenAmount, 18)), Math.floor(Number(BigInt("0x36d2716e67a7d368a7d02") / E18)));
  const n = curveNumbers({v_eth: "194444444425000000000000", v_token: "1111111111000000000000000000", target: "420442877323058943955827"}, t.realEth!, t.sold!)!;
  assert.ok(n.progress > 4.9 && n.progress < 5.1, `bonding ${n.progress}`);
  assert.ok(n.price > 0.000214 && n.price < 0.00022, `price ${n.price}`);
});

test("a real memeko sell (0xd2c11f1d…): the seller got 204.9 CORE", () => {
  const log = {
    address: POOL,
    topics: ["0x2a4943814d663ce264e1d6189fe907df85c7e33d252a60282a8984f2574b3505", topicOf(TOKEN), topicOf(USER)],
    data: `0x${["1237668375926097947316479", "204895005338592851088", "2179734099346732458", "10898670496733662291", "3923521378824118424", "22302490380108673953194", "514074226951714112068", "2929821119868603583015435"].map(hex).join("")}`,
    blockNumber: 10, transactionHash: `0x${"d2".repeat(32)}`, logIndex: 1,
  };
  const t = decodeCurveTrade(log)!;
  assert.equal(t.isBuy, false);
  assert.equal(t.trader, USER);
  assert.equal(units(t.quoteAmount, 18).toFixed(1), "204.9");
  assert.equal(t.realEth, 514074226951714112068n);
});

test("Uniswap v2 / ArcherSwap swap: token out of the pool = buy", () => {
  // token0 = TOKEN, token1 = WCORE. 50 CORE in, 1000 TOKEN out.
  const log = makeLog(swapV2Abi as never, "Swap", {sender: USER, amount0In: 0n, amount1In: 50n * E18, amount0Out: 1000n * E18, amount1Out: 0n, to: USER}, POOL, 11);
  const t = decodePoolTrade(log, {token0: TOKEN, token1: WCORE}, TOKEN)!;
  assert.equal(t.isBuy, true);
  assert.equal(t.tokenAmount, 1000n * E18);
  assert.equal(t.quote, WCORE);
  assert.equal(t.quoteAmount, 50n * E18);
  assert.equal(t.trader, null);
  // The same swap seen from WCORE's side is a sell of WCORE.
  assert.equal(decodePoolTrade(log, {token0: TOKEN, token1: WCORE}, WCORE)!.isBuy, false);
});

test("Velodrome v2 swap, token is token1", () => {
  const log = makeLog(swapVeloAbi as never, "Swap", {sender: USER, to: USER, amount0In: 20n * E18, amount1In: 0n, amount0Out: 0n, amount1Out: 7n * E18}, POOL, 12);
  const t = decodePoolTrade(log, {token0: WCORE, token1: TOKEN}, TOKEN)!;
  assert.equal(t.isBuy, true);
  assert.equal(t.tokenAmount, 7n * E18);
  assert.equal(t.quoteAmount, 20n * E18);
});

test("v3 / Slipstream swap: negative amount = out of the pool", () => {
  const buy = makeLog(swapV3Abi as never, "Swap", {sender: USER, recipient: USER, amount0: -300n * E18, amount1: 9n * E18, sqrtPriceX96: 1n, liquidity: 1n, tick: 0}, POOL, 13);
  const t = decodePoolTrade(buy, {token0: TOKEN, token1: WCORE}, TOKEN)!;
  assert.equal(t.isBuy, true);
  assert.equal(t.tokenAmount, 300n * E18);
  assert.equal(t.quoteAmount, 9n * E18);
  const sell = makeLog(swapV3Abi as never, "Swap", {sender: USER, recipient: USER, amount0: 300n * E18, amount1: -9n * E18, sqrtPriceX96: 1n, liquidity: 1n, tick: 0}, POOL, 13);
  assert.equal(decodePoolTrade(sell, {token0: TOKEN, token1: WCORE}, TOKEN)!.isBuy, false);
});

test("not our token, or a broken swap, gives nothing", () => {
  const log = makeLog(swapV2Abi as never, "Swap", {sender: USER, amount0In: 0n, amount1In: E18, amount0Out: E18, amount1Out: 0n, to: USER}, POOL, 14);
  assert.equal(decodePoolTrade(log, {token0: OTHER, token1: WCORE}, TOKEN), null);
  const both = makeLog(swapV2Abi as never, "Swap", {sender: USER, amount0In: E18, amount1In: E18, amount0Out: 0n, amount1Out: 0n, to: USER}, POOL, 14);
  assert.equal(decodePoolTrade(both, {token0: TOKEN, token1: WCORE}, TOKEN), null);
});

test("launch and graduation events", () => {
  const l = makeLog(curveAbi as never, "CurveInitialized", {token: TOKEN, creator: USER, vault: OTHER, virtualEthReserve: 5n, virtualTokenReserve: 6n, graduationEthTarget: 7n, maxBuyLimit: 1n, platformFeeBps: 100, buyTaxBps: 0, sellTaxBps: 0, buybackBps: 5000, dividendsBps: 2500}, OTHER, 5);
  assert.equal(l.topics[0], "0x420e3ad44c185c1ed702f7b7532562193fd166b44c3e49f15efc5acf3c6f925c", "same event as on the chain");
  assert.deepEqual(decodeLaunch(l), {token: TOKEN, creator: USER, vault: OTHER, virtualEth: 5n, virtualToken: 6n, target: 7n, block: 5});
  const g = makeLog(curveAbi as never, "TokenGraduated", {token: TOKEN, pair: POOL, ethLiquidity: 1n, tokenLiquidity: 1n, tokensBurned: 1n, lpBurned: 1n}, OTHER, 6);
  assert.equal(g.topics[0], "0x76a1194cd7733711a5842367dcc04894134162b09650184263cb04e2f5811bd0", "same event as on the chain");
  assert.deepEqual(decodeGraduated(g), {token: TOKEN, pair: POOL});
});

test("units", () => {
  assert.equal(units(1500000n, 6), 1.5);
  assert.equal(units(25n * 10n ** 17n, 18), 2.5);
});

test("RPC order: your RPC first, then the free public ones", async () => {
  const {rpcUrls, PUBLIC_RPCS} = await import("../src/chain");
  assert.deepEqual(rpcUrls("https://my.rpc/key"), ["https://my.rpc/key", ...PUBLIC_RPCS]);
  assert.deepEqual(rpcUrls(""), PUBLIC_RPCS);
  assert.equal(rpcUrls()[0], "https://rpc.coredao.org");
});
