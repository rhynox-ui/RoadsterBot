// Watches Core and posts buys. Runs from the every-minute cron.
import {tradeCron} from "./trade";
import type {PublicClient} from "viem";
import {GRAD_DEX, TOPIC, WCORE} from "./chain";
import {allWatches, getMeta, releaseLock, setMeta, takeLock} from "./db";
import {decodeCurveTrade, decodeGraduated, decodeLaunch, decodePoolTrade, units, type RawLog, type Trade} from "./decode";
import type {Env} from "./env";
import {buttons, caption, passes, type Alert, type Watch} from "./format";
import {memekoHolders, syncHolders} from "./holders";
import {curveNumbers, dexName, ensurePool, ensureToken, geckoHolders, getToken, markMemeko, memekoCurve, POOL_REFRESH_MS, quoteUsd, refreshPools, type PoolRow} from "./market";
import {webhookToken, type Telegram} from "./telegram";
import {GROUP_COMMANDS, RESERVED} from "./bot";
import {deleteDue, guardCron} from "./guard";
import {newsCron} from "./news";
import {stickerCron} from "./stickers";
import {pollRaids, RAID_POLL_MS} from "./raid";
import {syncAllMenus} from "./replies";

export interface ScanDeps {
  env: Env;
  db: D1Database;
  tg: Telegram;
  client: PublicClient;
}

const lc = (s: string) => s.toLowerCase();
const SWAP_TOPICS = [TOPIC.bought, TOPIC.sold, TOPIC.graduated, TOPIC.swapV2, TOPIC.swapVelo, TOPIC.swapV3, TOPIC.swapCakeV3];
/** Most blocks read per poll (Core makes one every 3 seconds). */
const MAX_RANGE = 2000;
/** After a long stop, start near the head instead of posting old buys. */
const MAX_GAP = 1200;
const ALERTS_PER_CHAT_PER_RUN = 15;

async function getLogs(client: PublicClient, address: string[], topics: string[], from: number, to: number): Promise<RawLog[]> {
  const out: RawLog[] = [];
  for (let i = 0; i < address.length; i += 200) {
    const logs = (await client.request({
      method: "eth_getLogs",
      params: [{address: address.slice(i, i + 200) as `0x${string}`[], topics: [topics as `0x${string}`[]], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}`}],
    } as never)) as RawLog[];
    out.push(...logs);
  }
  return out;
}

/** The token moved to ArcherSwap: from now on its pool is watched too. */
async function graduate(d: ScanDeps, g: {token: string; pair: string}): Promise<PoolRow> {
  await markMemeko(d.db, {address: g.token, pair: g.pair, graduated: true});
  return ensurePool(d.db, d.client, g.pair, GRAD_DEX);
}

/** Reads every memeko launch and graduation since the start block, a few chunks per run. */
export async function backfillLaunches(d: ScanDeps, head: number, chunk = 10_000, maxChunks = 10): Promise<number> {
  const start = Number(d.env.START_BLOCK) - 1;
  let cursor = Number((await getMeta(d.db, "launch_cursor"))?.value ?? start);
  for (let i = 0; i < maxChunks && cursor < head; i++) {
    const from = cursor + 1;
    const to = Math.min(head, from + chunk - 1);
    const logs = await getLogs(d.client, [d.env.CURVE], [TOPIC.launched, TOPIC.graduated], from, to);
    for (const log of logs) {
      const l = decodeLaunch(log);
      if (l) {
        await markMemeko(d.db, {...l, address: l.token});
        // Name and ticker, so "/add $TICKER" can find it.
        await ensureToken(d.db, d.client, l.token);
      }
      const g = decodeGraduated(log);
      if (g) await graduate(d, g);
    }
    cursor = to;
    await setMeta(d.db, "launch_cursor", String(cursor));
  }
  return cursor;
}

/** Looks up pools again for one watched token whose list is older than 6 hours. */
async function refreshOneStalePool(d: ScanDeps, now: number) {
  const row = await d.db
    .prepare(
      `SELECT w.token FROM watches w LEFT JOIN pool_scans p ON p.token = w.token
       WHERE w.token != '*' AND (p.scanned_at IS NULL OR p.scanned_at < ?) LIMIT 1`,
    )
    .bind(now - POOL_REFRESH_MS)
    .first<{token: string}>();
  if (row) await refreshPools(d.db, d.client, row.token, now).catch(() => 0);
}

interface Plan {
  addresses: string[];
  pools: Map<string, PoolRow>;
  /** token → watches that want it. */
  byToken: Map<string, Watch[]>;
  allMemeko: Watch[];
}

async function plan(d: ScanDeps, watches: Watch[]): Promise<Plan> {
  const byToken = new Map<string, Watch[]>();
  const allMemeko: Watch[] = [];
  for (const w of watches) {
    if (w.paused) continue;
    if (w.token === "*") allMemeko.push(w);
    else byToken.set(w.token, [...(byToken.get(w.token) ?? []), w]);
  }
  const pools = new Map<string, PoolRow>();
  const tokens = [...byToken.keys()];
  for (let i = 0; i < tokens.length; i += 50) {
    const part = tokens.slice(i, i + 50);
    const q = part.map(() => "?").join(",");
    const rows = await d.db.prepare(`SELECT * FROM pools WHERE ok = 1 AND (token0 IN (${q}) OR token1 IN (${q}))`).bind(...part, ...part).all<PoolRow>();
    for (const p of rows.results ?? []) pools.set(p.address, p);
  }
  if (allMemeko.length) {
    // After graduation every memeko token trades in its ArcherSwap pair.
    const grads = await d.db.prepare("SELECT pair FROM tokens WHERE memeko = 1 AND graduated = 1 AND pair IS NOT NULL").all<{pair: string}>();
    for (const g of grads.results ?? []) {
      if (pools.has(g.pair)) continue;
      const p = await ensurePool(d.db, d.client, g.pair, GRAD_DEX);
      if (p.ok) pools.set(p.address, p);
    }
  }
  return {addresses: [lc(d.env.CURVE), ...pools.keys()], pools, byToken, allMemeko};
}

/** Which watches care about this trade. */
async function watchersFor(d: ScanDeps, p: Plan, t: Trade): Promise<Watch[]> {
  const out = [...(p.byToken.get(t.token) ?? [])];
  if (p.allMemeko.length) {
    const tok = await getToken(d.db, t.token);
    if (t.source === "curve" || tok?.memeko) for (const w of p.allMemeko) if (!out.some((o) => o.chat_id === w.chat_id)) out.push(w);
  }
  return out;
}

/** All the numbers for one trade's alert. */
async function buildAlert(d: ScanDeps, t: Trade, pool: PoolRow | undefined, txFrom: Map<string, string>): Promise<Alert | null> {
  const tok = await ensureToken(d.db, d.client, t.token);
  if (!tok) return null;
  const q = await ensureToken(d.db, d.client, t.quote);
  const qDec = q?.decimals ?? 18;
  const px = await quoteUsd(d.db, d.client, t.quote);
  const quoteAmount = units(t.quoteAmount, qDec);
  const tokenAmount = units(t.tokenAmount, tok.decimals);
  const usd = px === null ? null : quoteAmount * px;
  let tokRow = tok;
  let progress: number | null = null;
  let priceUsd: number | null = usd !== null && tokenAmount > 0 ? usd / tokenAmount : null;
  if (t.source === "curve") {
    if (!tok.v_eth) {
      // Launch not read yet: ask the curve itself.
      const c = await memekoCurve(d.env, d.client, t.token).catch(() => null);
      if (c) await markMemeko(d.db, c);
      tokRow = (await getToken(d.db, t.token)) ?? tok;
    }
    const n = curveNumbers(tokRow, t.realEth ?? 0n, t.sold ?? 0n);
    if (n) {
      progress = n.progress;
      if (px !== null) priceUsd = n.price * px * 10 ** (tok.decimals - 18);
    }
  }
  const supply = units(BigInt(tok.supply || "0"), tok.decimals);
  const mcapUsd = priceUsd !== null && supply > 0 ? priceUsd * supply : null;
  const memeko = t.source === "curve" || !!tokRow.memeko;
  const holders = (memeko ? await memekoHolders(d.db, d.client, tokRow, t.block, d.env.CURVE) : null) ?? (await geckoHolders(d.db, t.token));
  const trader = await traderOf(d, t, txFrom);
  const qSym = lc(t.quote) === WCORE ? "CORE" : q?.symbol || "?";
  return {
    symbol: tok.symbol,
    name: tok.name,
    token: t.token,
    isBuy: t.isBuy,
    usd,
    quoteAmount,
    quoteSymbol: qSym,
    tokenAmount,
    trader,
    tx: t.tx,
    priceUsd,
    mcapUsd,
    holders,
    source: t.source,
    progress,
    dex: pool ? dexName(pool.dex) : "",
    memeko,
    pool: t.pool,
    site: d.env.MEMEKO_SITE,
  };
}

async function traderOf(d: ScanDeps, t: Trade, txFrom: Map<string, string>): Promise<string> {
  if (t.trader) return t.trader;
  const have = txFrom.get(t.tx);
  if (have) return have;
  const tx = await d.client.getTransaction({hash: t.tx as `0x${string}`}).catch(() => null);
  const from = tx ? lc(tx.from) : t.pool;
  txFrom.set(t.tx, from);
  return from;
}

/** Trades by wallets that bought AND sold the same token in the same block (MEV / sandwich bots). */
export async function mevKeys(d: ScanDeps, trades: Trade[], txFrom: Map<string, string>): Promise<Set<string>> {
  const groups = new Map<string, Trade[]>();
  for (const t of trades) groups.set(`${t.block}:${t.token}`, [...(groups.get(`${t.block}:${t.token}`) ?? []), t]);
  const out = new Set<string>();
  for (const g of groups.values()) {
    if (!g.some((t) => t.isBuy) || !g.some((t) => !t.isBuy)) continue;
    const byWallet = new Map<string, Trade[]>();
    for (const t of g) {
      const w = await traderOf(d, t, txFrom);
      byWallet.set(w, [...(byWallet.get(w) ?? []), t]);
    }
    for (const ts of byWallet.values()) if (ts.some((t) => t.isBuy) && ts.some((t) => !t.isBuy)) for (const t of ts) out.add(t.key);
  }
  return out;
}

export interface PollResult {
  from: number;
  to: number;
  logs: number;
  trades: number;
  sent: number;
}

/** One pass: read new blocks, post the buys that pass each chat's filters. */
export async function pollOnce(d: ScanDeps, sentPerChat: Map<string, number>): Promise<PollResult | null> {
  const head = Number(await d.client.getBlockNumber({cacheTime: 0}));
  const saved = await getMeta(d.db, "cursor");
  let from = saved ? Number(saved.value) + 1 : head - 15;
  if (head - from > MAX_GAP) from = head - 15;
  if (from > head) return null;
  const to = Math.min(head, from + MAX_RANGE - 1);
  const watches = await allWatches(d.db);
  if (!watches.some((w) => !w.paused)) {
    await setMeta(d.db, "cursor", String(to));
    return {from, to, logs: 0, trades: 0, sent: 0};
  }
  const p = await plan(d, watches);
  const logs = await getLogs(d.client, p.addresses, SWAP_TOPICS, from, to);
  // A token that graduates in these very blocks: read its new pool too, so the first DEX buys aren't missed.
  const grads = logs.map(decodeGraduated).filter((g) => g !== null);
  const fresh: string[] = [];
  for (const g of grads) {
    const pool = await graduate(d, g);
    if (!pool.ok || p.pools.has(pool.address)) continue;
    p.pools.set(pool.address, pool);
    fresh.push(pool.address);
  }
  if (fresh.length) logs.push(...(await getLogs(d.client, fresh, SWAP_TOPICS, from, to)));
  logs.sort((a, b) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber)) || Number(BigInt(a.logIndex) - BigInt(b.logIndex)));
  const txFrom = new Map<string, string>();
  let trades = 0;
  let sent = 0;
  // 1) Read every trade in these blocks.
  const found: {t: Trade; pool?: PoolRow}[] = [];
  for (const log of logs) {
    const addr = lc(log.address);
    if (addr === lc(d.env.CURVE)) {
      const t = decodeCurveTrade(log);
      if (t) found.push({t});
    } else {
      const pool = p.pools.get(addr);
      if (!pool?.token0 || !pool.token1) continue;
      for (const side of [pool.token0, pool.token1]) {
        const t = decodePoolTrade(log, {token0: pool.token0, token1: pool.token1}, side);
        if (t) found.push({t, pool});
      }
    }
  }
  // 2) MEV bots: the same wallet buys and sells the same token in the same block.
  const mev = await mevKeys(d, found.map((f) => f.t), txFrom);
  // 3) Post what each chat wants.
  for (const {t, pool} of found) {
    const ws = await watchersFor(d, p, t);
    if (!ws.length) continue;
    trades++;
    const isMev = mev.has(t.key);
    // Cheap first check (without dollars or market cap) so we don't price trades nobody wants.
    if (!ws.some((w) => passes({...w, min_usd: 0}, {isBuy: t.isBuy, usd: null, source: t.source, mev: isMev}))) continue;
    // Chats that already got their share this minute don't cost any more lookups (very busy tokens).
    if (ws.every((w) => (sentPerChat.get(w.chat_id) ?? 0) >= ALERTS_PER_CHAT_PER_RUN)) continue;
    const a = await buildAlert(d, t, pool, txFrom);
    if (!a) continue;
    for (const w of ws) {
      if (!passes(w, {isBuy: t.isBuy, usd: a.usd, source: t.source, mcap: a.mcapUsd, mev: isMev})) continue;
      const n = sentPerChat.get(w.chat_id) ?? 0;
      if (n >= ALERTS_PER_CHAT_PER_RUN) continue;
      const ins = await d.db.prepare("INSERT OR IGNORE INTO sent (chat_id, log_key, ts) VALUES (?, ?, ?)").bind(w.chat_id, t.key, Date.now()).run();
      if ((ins.meta?.changes ?? 0) === 0) continue; // already posted
      const r = await d.tg.sendAlert(w.chat_id, caption(a, w), buttons(a, w), {type: w.media_type, id: w.media_id});
      if (r.ok) {
        sent++;
        sentPerChat.set(w.chat_id, n + 1);
      } else if (r.error_code === 403 || /chat not found/i.test(r.description ?? "")) {
        // The bot was removed from the chat: stop posting there.
        await d.db.prepare("DELETE FROM watches WHERE chat_id = ?").bind(w.chat_id).run();
      }
    }
  }
  await setMeta(d.db, "cursor", String(to));
  return {from, to, logs: logs.length, trades, sent};
}

export async function ensureWebhook(env: Env, db: D1Database, tg: Telegram, base: string): Promise<boolean> {
  const url = `${base.replace(/\/+$/, "")}/telegram`;
  // Saved with the command list, so a new command list is sent to Telegram too.
  const mark = `${url}|${GROUP_COMMANDS.map((c) => c.command).join(",")}`;
  const have = await getMeta(db, "webhook");
  if (have?.value === mark) return true;
  const r = await tg.call("setWebhook", {
    url,
    secret_token: await webhookToken(env.TELEGRAM_WEBHOOK_SECRET),
    allowed_updates: ["message", "edited_message", "channel_post", "callback_query", "my_chat_member"],
    drop_pending_updates: false,
  });
  if (!r.ok) {
    // Saved so it can be read from the database (no secrets in it: Telegram's own error text).
    await setMeta(db, "webhook_error", String(r.description ?? r.error_code ?? "unknown").slice(0, 200));
    return false;
  }
  await tg.call("setMyCommands", {
    commands: GROUP_COMMANDS,
  });
  await setMeta(db, "webhook", mark);
  await db.prepare("DELETE FROM meta WHERE key = 'webhook_error'").run();
  return true;
}

/** The cron run: about 50 seconds of polling every few seconds. */
export async function runScan(d: ScanDeps, budgetMs = 50_000, pollMs = 4_000): Promise<void> {
  const started = Date.now();
  if (!(await takeLock(d.db, "scan", 70_000))) return;
  try {
    // The address comes from the settings, or from the time /setup was opened.
    const base = d.env.PUBLIC_URL?.trim() || (await getMeta(d.db, "public_url"))?.value;
    if (base) {
      await ensureWebhook(d.env, d.db, d.tg, base).catch((e) => setMeta(d.db, "webhook_error", String((e as Error)?.message ?? e).slice(0, 200)));
    }
    // A chain problem here must not stop raids or later polls.
    await d.client
      .getBlockNumber()
      .then(async (head) => {
        await backfillLaunches(d, Number(head));
        await syncHolders(d.db, d.client, Number(head));
      })
      .catch((e) => console.log("launches", String(e)));
    await refreshOneStalePool(d, started).catch(() => undefined);
    await d.db.prepare("DELETE FROM sent WHERE ts < ?").bind(started - 2 * 86400_000).run();
    await syncAllMenus({db: d.db, tg: d.tg, site: d.env.MEMEKO_SITE}, GROUP_COMMANDS, RESERVED).catch((e) => console.log("menus", String((e as Error)?.message ?? e)));
    const sentPerChat = new Map<string, number>();
    let lastRaidPoll = 0;
    let raidJob: Promise<unknown> | null = null;
    // Protection timers (late join checks, timed deletes, repeating posts) also run beside the buy scan.
    let guardJob: Promise<unknown> | null = guardCron({db: d.db, tg: d.tg}).catch((e) => console.log("guard", String((e as Error)?.message ?? e))).finally(() => (guardJob = null));
    let lastDelete = Date.now();
    // Trading only finishes what people already started. It runs beside everything else and can never hold it up.
    const tradeJob = tradeCron({env: d.env, db: d.db, tg: d.tg, client: d.client}).catch((e) => console.log("trade cron", String((e as Error)?.message ?? e).slice(0, 200)));
    // Game news is small and beside everything else too.
    const newsJob = newsCron({db: d.db, tg: d.tg}).catch((e) => console.log("news", String((e as Error)?.message ?? e).slice(0, 200)));
    const stickerJob = stickerCron({db: d.db, tg: d.tg}).catch((e) => console.log("stickers", String((e as Error)?.message ?? e).slice(0, 200)));
    while (Date.now() - started < budgetMs) {
      const t0 = Date.now();
      try {
        await pollOnce(d, sentPerChat);
      } catch (e) {
        console.log("poll", String((e as Error)?.message ?? e));
      }
      // Raids run next to the buy scan, never in front of it: a slow X mirror can't delay buy alerts.
      if (!guardJob && Date.now() - lastDelete >= 10_000) {
        lastDelete = Date.now();
        guardJob = deleteDue({db: d.db, tg: d.tg}).catch((e) => console.log("delete", String((e as Error)?.message ?? e))).finally(() => (guardJob = null));
      }
      if (!raidJob && Date.now() - lastRaidPoll >= RAID_POLL_MS) {
        lastRaidPoll = Date.now();
        raidJob = pollRaids(d.db, d.tg)
          .catch((e) => console.log("raids", String((e as Error)?.message ?? e)))
          .finally(() => (raidJob = null));
      }
      const wait = pollMs - (Date.now() - t0);
      if (Date.now() - started + Math.max(wait, 0) >= budgetMs) break;
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
    if (raidJob) await raidJob;
    if (guardJob) await guardJob;
    await Promise.race([Promise.all([tradeJob, newsJob, stickerJob]), new Promise((r) => setTimeout(r, 3_000))]);
  } finally {
    await releaseLock(d.db, "scan");
  }
}
