import assert from "node:assert/strict";
import {test} from "node:test";
import {addWatch, type Deps} from "../src/bot";
import {curveAbi, erc20Abi, FACTORIES, swapV2Abi, swapV3Abi} from "../src/chain";
import {chatWatches, setMeta} from "../src/db";
import {memekoHolders, syncHolders} from "../src/holders";
import {getToken, POOL_REFRESH_MS} from "../src/market";
import {backfillLaunches, pollOnce, runScan} from "../src/scan";
import {curveLog, CURVE_ROW, env, fakeClient, fakeTelegram, makeLog, memoryD1, mockFetch, VAULT} from "./helpers";

const GROUP = "-1001";
const GROUP2 = "-1002";
const CURVE = "0x8692374f762a228f14c9d8fe83cbfc25262ac0b1";
const ROADSTER = "0x9bef3427e345dede701f75d3255e8e329df7e7fe";
const PAIR = "0x2d2198b540785e7df4aa80aeac6fe026bfeb8e9c";
const OTHER = "0x5555555555555555555555555555555555555555";
const OTHER_POOL = "0x6666666666666666666666666666666666666666";
const WCORE = "0x40375c92d9faf44d2f9db9bd9ba41a3317a2404f";
const USDT = "0x900101d06a7426441ae63e9ab3b9b0f63be145f1";
const BUYER = "0x3333333333333333333333333333333333333333";
const E18 = 10n ** 18n;

const routes = {"/pools?page=1": {data: [{attributes: {address: OTHER_POOL}, relationships: {dex: {data: {id: "icecreamswap-v3-core"}}}}]}, "/info": {data: {attributes: {holders: {count: 77}}}}};

const curveBuy = (core: bigint, block: number, isBuy = true) => curveLog({token: ROADSTER, who: BUYER, isBuy, core, block, curve: CURVE});

const launchLog = (block: number) =>
  makeLog(curveAbi as never, "CurveInitialized", {token: ROADSTER, creator: BUYER, vault: VAULT, virtualEthReserve: CURVE_ROW.virtualEth, virtualTokenReserve: CURVE_ROW.virtualToken, graduationEthTarget: CURVE_ROW.target, maxBuyLimit: 1n, platformFeeBps: 100, buyTaxBps: 0, sellTaxBps: 0, buybackBps: 0, dividendsBps: 0}, CURVE, block);
const gradLog = (block: number) => makeLog(curveAbi as never, "TokenGraduated", {token: ROADSTER, pair: PAIR, ethLiquidity: 1n, tokenLiquidity: 1n, tokensBurned: 1n, lpBurned: 1n}, CURVE, block);
const pairBuy = (block: number) => makeLog(swapV2Abi as never, "Swap", {sender: BUYER, amount0In: 0n, amount1In: 3000n * E18, amount0Out: 5_000_000n * E18, amount1Out: 0n, to: BUYER}, PAIR, block);
const transfer = (from: string, to: string, value: bigint, block: number) => makeLog(erc20Abi as never, "Transfer", {from, to, value}, ROADSTER, block);

function setup(logs: any[], head = 1000, extra: Record<string, unknown> = {}) {
  const db = memoryD1();
  const {tg, calls} = fakeTelegram({admins: [1]});
  const {client, state} = fakeClient({curves: [ROADSTER], 
    ...extra,
    head,
    logs,
    coreUsd: 0.5,
    tokens: {
      [ROADSTER]: {name: "Roadster", symbol: "ROADSTER", decimals: 18, supply: 10n ** 27n},
      [OTHER]: {name: "Other", symbol: "OTH", decimals: 18, supply: 10n ** 24n},
      [WCORE]: {name: "Wrapped CORE", symbol: "WCORE", decimals: 18, supply: 10n ** 27n},
      [USDT]: {name: "Tether USD", symbol: "USDT", decimals: 18, supply: 10n ** 27n},
    },
    pools: {[PAIR]: [ROADSTER, WCORE], [OTHER_POOL]: [USDT, OTHER]},
  });
  const d: Deps = {env: env(db), db, tg, client};
  return {d, db, calls, state};
}
const alerts = (calls: any[], chat?: string) => calls.filter((c) => ["sendMessage", "sendAnimation"].includes(c.method) && (!chat || c.body.chat_id === chat) && /Buy!|Sell!/.test(c.body.text ?? c.body.caption ?? ""));
const textOf = (c: any) => c.body.text ?? c.body.caption;

test("before graduation: curve buy is posted with bonding %, once", async () => {
  const m = mockFetch(routes);
  try {
    const {d, db, calls} = setup([curveBuy(100n, 990)]);
    await addWatch(d, GROUP, ROADSTER);
    await setMeta(db, "cursor", "980");
    const r = await pollOnce(d, new Map());
    assert.equal(r!.to, 1000);
    const a = alerts(calls, GROUP);
    assert.equal(a.length, 1);
    const t = textOf(a[0]);
    assert.match(t, /\$ROADSTER Buy!/);
    assert.match(t, /\$50\.00 \(100 CORE\)/); // 100 CORE × $0.50
    assert.match(t, /Bonding 42\.5%/);
    assert.match(t, /MCap \$5,000/); // 1e-5 CORE × $0.5 × 1e9 supply
    assert.match(t, /0x3333/);
    // Running the same blocks again never posts twice.
    await setMeta(db, "cursor", "980");
    await pollOnce(d, new Map());
    assert.equal(alerts(calls, GROUP).length, 1);
  } finally {
    m.restore();
  }
});

test("after graduation: ArcherSwap pool buy is posted (all memeko tokens mode)", async () => {
  const m = mockFetch(routes);
  try {
    const launched = launchLog(200);
    const grad = gradLog(500);
    const swap = makeLog(swapV2Abi as never, "Swap", {sender: BUYER, amount0In: 0n, amount1In: 3000n * E18, amount0Out: 5_000_000n * E18, amount1Out: 0n, to: BUYER}, PAIR, 995);
    const {d, db, calls} = setup([launched, grad, swap]);
    await backfillLaunches(d, 1000);
    const tok = await db.prepare("SELECT * FROM tokens WHERE address = ?").bind(ROADSTER).first<any>();
    assert.equal(tok.memeko, 1);
    assert.equal(tok.graduated, 1);
    await addWatch(d, GROUP, "all");
    await setMeta(db, "cursor", "990");
    await pollOnce(d, new Map());
    const a = alerts(calls, GROUP);
    assert.equal(a.length, 1);
    const t = textOf(a[0]);
    assert.match(t, /WHALE BUY/); // $1,500 ≥ $1,000
    assert.match(t, /ArcherSwap · 🎓 Graduated/);
    assert.match(t, /0x1111/, "DEX buyer = the transaction sender");
  } finally {
    m.restore();
  }
});

test("any Core token: buys in a v3 pool found on GeckoTerminal", async () => {
  const m = mockFetch(routes);
  try {
    const swap = makeLog(swapV3Abi as never, "Swap", {sender: BUYER, recipient: BUYER, amount0: 250n * E18, amount1: -10n * E18, sqrtPriceX96: 1n, liquidity: 1n, tick: 0}, OTHER_POOL, 999);
    const {d, db, calls} = setup([swap]);
    const r = await addWatch(d, GROUP, OTHER);
    assert.ok(!("error" in r) && r.pools === 1);
    await setMeta(db, "cursor", "990");
    await pollOnce(d, new Map());
    const t = textOf(alerts(calls, GROUP)[0]);
    assert.match(t, /\$OTH Buy!/);
    assert.match(t, /\$250\.00 \(250 USDT\)/);
    assert.match(t, /IceCreamSwap v3/);
    assert.match(t, /Holders 77/);
  } finally {
    m.restore();
  }
});

test("filters per chat: min buy, sells, source, paused; media is used", async () => {
  const m = mockFetch(routes);
  try {
    const {d, db, calls} = setup([curveBuy(10n, 991), curveBuy(400n, 992), curveBuy(50n, 993, false)]);
    await addWatch(d, GROUP, ROADSTER);
    await addWatch(d, GROUP2, ROADSTER);
    const [w1] = await chatWatches(db, GROUP);
    const [w2] = await chatWatches(db, GROUP2);
    // Group 1: min $15, sells on, GIF. Group 2: DEX only.
    await db.prepare("UPDATE watches SET min_usd = 15, sells = 1, media_type = 'animation', media_id = 'GIF' WHERE id = ?").bind(w1.id).run();
    await db.prepare("UPDATE watches SET source = 'dex' WHERE id = ?").bind(w2.id).run();
    await setMeta(db, "cursor", "990");
    await pollOnce(d, new Map());
    const g1 = alerts(calls, GROUP);
    assert.equal(g1.length, 2, "the $5 buy is under the minimum; the $200 buy and the $25 sell are posted");
    assert.ok(g1.every((c) => c.method === "sendAnimation" && c.body.animation === "GIF"));
    assert.match(textOf(g1[1]), /Sell!/);
    assert.equal(alerts(calls, GROUP2).length, 0, "DEX-only chat ignores curve buys");
  } finally {
    m.restore();
  }
});

test("bot kicked from a chat (403) → that chat's tokens are removed", async () => {
  const m = mockFetch(routes);
  try {
    const db = memoryD1();
    const {tg} = fakeTelegram({fail: (method) => (method === "sendMessage" ? {ok: false, error_code: 403, description: "Forbidden: bot was kicked"} : null)});
    const {client} = fakeClient({curves: [ROADSTER], head: 1000, logs: [curveBuy(100n, 995)], tokens: {[ROADSTER]: {name: "Roadster", symbol: "ROADSTER", decimals: 18, supply: 10n ** 27n}, [WCORE]: {name: "W", symbol: "WCORE", decimals: 18, supply: 1n}}});
    const d: Deps = {env: env(db), db, tg, client};
    await addWatch(d, GROUP, ROADSTER);
    await setMeta(db, "cursor", "990");
    await pollOnce(d, new Map());
    assert.equal((await chatWatches(db, GROUP)).length, 0);
  } finally {
    m.restore();
  }
});

test("after a long stop it starts near the head, not with hours of old buys", async () => {
  const m = mockFetch(routes);
  try {
    const {d, db, state} = setup([], 100_000);
    await addWatch(d, GROUP, ROADSTER);
    await setMeta(db, "cursor", "10");
    const r = await pollOnce(d, new Map());
    assert.equal(r!.from, 100_000 - 15);
    assert.ok(state.getLogsCalls[0].address.includes(CURVE.toLowerCase()));
  } finally {
    m.restore();
  }
});

const ZERO = "0x0000000000000000000000000000000000000000";
const A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

test("holders are counted from the token's transfers: no curve, vault, pool, burned or emptied wallets", async () => {
  const m = mockFetch({});
  try {
    const logs = [
      launchLog(200),
      transfer(ZERO, CURVE, 1000n, 200),
      transfer(CURVE, BUYER, 100n, 300),
      transfer(CURVE, A, 50n, 400),
      transfer(CURVE, VAULT, 5n, 450),
      transfer(A, "0x000000000000000000000000000000000000dEaD", 10n, 460),
      transfer(CURVE, OTHER, 7n, 470),
      transfer(OTHER, CURVE, 7n, 480), // sold everything
      curveBuy(100n, 990),
    ];
    const {d, db, calls} = setup(logs);
    await backfillLaunches(d, 1000);
    await addWatch(d, GROUP, ROADSTER);
    await setMeta(db, "cursor", "980");
    await pollOnce(d, new Map());
    assert.match(textOf(alerts(calls, GROUP)[0]), /Holders 2\n/);
  } finally {
    m.restore();
  }
});

test("the count catches up in steps for an old token, and shows once it is complete", async () => {
  const {d, db} = setup([launchLog(200), transfer(ZERO, BUYER, 5n, 300), transfer(BUYER, A, 2n, 90_000)], 100_000);
  await backfillLaunches(d, 100_000, 10_000, 20);
  const tok = (await getToken(db, ROADSTER))!;
  assert.equal(await memekoHolders(db, d.client, tok, 100_000, CURVE), null, "still behind");
  await syncHolders(db, d.client, 100_000, 20);
  assert.equal(await memekoHolders(db, d.client, tok, 100_000, CURVE), 2);
});

test("a watched token that graduates: its first ArcherSwap buys in the same blocks are posted", async () => {
  const m = mockFetch({});
  try {
    const {d, db, calls} = setup([curveBuy(100n, 991), gradLog(992), pairBuy(993)]);
    await addWatch(d, GROUP, ROADSTER);
    await setMeta(db, "cursor", "990");
    await pollOnce(d, new Map());
    const a = alerts(calls, GROUP).map(textOf);
    assert.equal(a.length, 2);
    assert.match(a[0], /Bonding/);
    assert.match(a[1], /ArcherSwap · 🎓 Graduated/);
  } finally {
    m.restore();
  }
});

test("all memeko tokens: a brand new launch posts even before its launch was read", async () => {
  const m = mockFetch({});
  try {
    const {d, db, calls} = setup([curveBuy(100n, 995)]);
    await addWatch(d, GROUP, "all");
    await setMeta(db, "cursor", "990");
    await pollOnce(d, new Map());
    assert.match(textOf(alerts(calls, GROUP)[0]), /\$ROADSTER Buy![\s\S]*Bonding 42\.5%/);
  } finally {
    m.restore();
  }
});

test("GeckoTerminal down: pools still come from the exchanges themselves, and it tries again in 30 minutes", async () => {
  const m = mockFetch({});
  try {
    const {d, db} = setup([], 1000, {pairs: {[`${FACTORIES[1].address}:${OTHER}:${USDT}`]: OTHER_POOL}});
    const now = 10 ** 12;
    d.now = now;
    const r = await addWatch(d, GROUP, OTHER);
    assert.ok(!("error" in r) && r.pools === 1);
    const p = await db.prepare("SELECT dex FROM pools WHERE address = ?").bind(OTHER_POOL).first<any>();
    assert.equal(p.dex, "archerswap");
    const s = await db.prepare("SELECT scanned_at FROM pool_scans WHERE token = ?").bind(OTHER).first<any>();
    assert.equal(s.scanned_at, now - POOL_REFRESH_MS + 30 * 60_000);
  } finally {
    m.restore();
  }
});

test("the every-minute run posts a buy by itself", async () => {
  const m = mockFetch({});
  try {
    const {d, db, calls} = setup([curveBuy(100n, 995)]);
    await addWatch(d, GROUP, ROADSTER);
    await setMeta(db, "cursor", "990");
    await runScan({env: d.env, db, tg: d.tg, client: d.client}, 300, 100);
    assert.equal(alerts(calls, GROUP).length, 1);
  } finally {
    m.restore();
  }
});
