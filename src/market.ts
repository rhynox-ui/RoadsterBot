// Token facts, prices, pools and memeko data. Read from the chain first; GeckoTerminal fills the gaps.
import type {PublicClient} from "viem";
import {CORE_USD_PAIR, curveViewAbi, erc20Abi, FACTORIES, factoryAbi, GRAD_DEX, pairAbi, STABLES, USDC, USDT, WCORE, ZERO} from "./chain";
import {cached} from "./db";
import type {Env} from "./env";

export interface TokenRow {
  address: string;
  name: string;
  symbol: string;
  decimals: number;
  supply: string;
  memeko: number;
  pair: string | null;
  graduated: number;
  /** memeko curve numbers (whole numbers as text), the token's fee vault and the block it launched in. */
  v_eth: string | null;
  v_token: string | null;
  target: string | null;
  vault: string | null;
  launch_block: number | null;
  updated_at: number;
}

export interface PoolRow {
  address: string;
  token0: string | null;
  token1: string | null;
  dex: string;
  ok: number;
}

const GECKO = "https://api.geckoterminal.com/api/v2";
const lc = (s: string) => s.toLowerCase();

export const DEX_NAMES: Record<string, string> = {
  "archerswap-new": "ArcherSwap",
  archerswap: "ArcherSwap",
  shadowswap: "ShadowSwap",
  "icecreamswap-core": "IceCreamSwap",
  "icecreamswap-v3-core": "IceCreamSwap v3",
  "sushiswap-v2-core": "SushiSwap",
  "sushiswap-v3-core": "SushiSwap v3",
  "lfgswap-core": "LFGSwap",
  "woofswap-core": "WOOFSwap",
  "spoon-exchange": "Spoon Exchange",
  satoshicoreswap: "SatoshiCoreSwap",
  corex: "COREx",
  viridian: "Viridian",
  pipiswap: "PipiSwap",
  cuanswap: "CuanSwap",
  nskswap: "NSKSwap",
  "molten-finance-v2": "Molten Finance",
  "falcox-swap": "FalcoX Swap",
};
/** How often a token's pools are looked up again, and how soon when GeckoTerminal didn't answer. */
export const POOL_REFRESH_MS = 6 * 3600_000;
const POOL_RETRY_MS = 30 * 60_000;

async function getJson<T>(url: string, timeoutMs = 8000): Promise<T | null> {
  try {
    const r = await fetch(url, {headers: {accept: "application/json"}, signal: AbortSignal.timeout(timeoutMs)});
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  }
}

export async function getToken(db: D1Database, address: string): Promise<TokenRow | null> {
  return (await db.prepare("SELECT * FROM tokens WHERE address = ?").bind(lc(address)).first<TokenRow>()) ?? null;
}

/** Reads a token from the chain (name, symbol, decimals, supply) and saves it. Null if it isn't a token. */
export async function ensureToken(db: D1Database, client: PublicClient, address: string, now = Date.now()): Promise<TokenRow | null> {
  address = lc(address);
  const row = await getToken(db, address);
  if (row && row.updated_at > 0 && now - row.updated_at < 10 * 60_000) return row;
  const c = {address: address as `0x${string}`, abi: erc20Abi};
  const r = await client
    .multicall({
      contracts: [
        {...c, functionName: "name"},
        {...c, functionName: "symbol"},
        {...c, functionName: "decimals"},
        {...c, functionName: "totalSupply"},
      ],
      allowFailure: true,
    })
    .catch(() => null);
  if (!r || r[2].status !== "success" || r[3].status !== "success") return row;
  const name = r[0].status === "success" ? String(r[0].result).slice(0, 64) : row?.name ?? "";
  const symbol = r[1].status === "success" ? String(r[1].result).slice(0, 24) : row?.symbol ?? "";
  const decimals = Number(r[2].result);
  const supply = String(r[3].result);
  await db
    .prepare(
      `INSERT INTO tokens (address, name, symbol, decimals, supply, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(address) DO UPDATE SET name = excluded.name, symbol = excluded.symbol, decimals = excluded.decimals,
       supply = excluded.supply, updated_at = excluded.updated_at`,
    )
    .bind(address, name, symbol, decimals, supply, now)
    .run();
  return getToken(db, address);
}

const geckoPrice = async (token: string): Promise<number | null> => {
  const j = await getJson<{data?: {attributes?: {token_prices?: Record<string, string | null>}}}>(`${GECKO}/simple/networks/core/token_price/${token}`);
  const v = Number(j?.data?.attributes?.token_prices?.[token]);
  return Number.isFinite(v) && v > 0 ? v : null;
};

/** CORE in dollars, from the ArcherSwap WCORE/USDT pool on the chain. */
export function coreUsd(db: D1Database, client: PublicClient): Promise<number | null> {
  return cached(db, "coreUsd", 60_000, async () => {
    const r = await client.readContract({address: CORE_USD_PAIR, abi: pairAbi, functionName: "getReserves"}).catch(() => null);
    const v = r ? Number(r[1]) / 1e6 / (Number(r[0]) / 1e18) : NaN;
    return Number.isFinite(v) && v > 0 ? v : geckoPrice(WCORE);
  });
}

/** Every pair the known exchanges have for a token with CORE, USDT or USDC. */
export async function chainPairs(client: PublicClient, token: string): Promise<{address: string; dex: string}[]> {
  const asks = FACTORIES.flatMap((f) => [WCORE, USDT, USDC].filter((q) => q !== lc(token)).map((q) => ({f, q})));
  const r = await client.multicall({
    contracts: asks.map(({f, q}) => ({address: f.address, abi: factoryAbi, functionName: "getPair" as const, args: [token as `0x${string}`, q as `0x${string}`] as const})),
    allowFailure: true,
  });
  return r.flatMap((x, i) => (x.status === "success" && lc(String(x.result)) !== ZERO ? [{address: lc(String(x.result)), dex: asks[i].f.dex}] : []));
}

/** Dollar price of a quote coin. USDT/USDC = $1, CORE from the chain, others from GeckoTerminal. */
export async function quoteUsd(db: D1Database, client: PublicClient, quote: string): Promise<number | null> {
  quote = lc(quote);
  if (STABLES.includes(quote)) return 1;
  if (quote === WCORE) return coreUsd(db, client);
  return cached(db, `px:${quote}`, 5 * 60_000, () => geckoPrice(quote));
}

export interface MemekoToken {
  address: string;
  virtualEth: bigint;
  virtualToken: bigint;
  target: bigint;
  vault: string;
  graduated: boolean;
  /** Most tokens one buy may take. */
  maxBuy: bigint;
  /** The token's own tax in hundredths of a percent. It stays after graduation. */
  buyTax: number;
  sellTax: number;
}

/** The token's memeko curve, straight from the contract. Null when it isn't a memeko token. */
export async function memekoCurve(env: Env, client: PublicClient, address: string): Promise<MemekoToken | null> {
  const r = await client.readContract({address: env.CURVE as `0x${string}`, abi: curveViewAbi, functionName: "curves", args: [address as `0x${string}`]});
  if (r[1] === 0n) return null;
  return {address: lc(address), virtualEth: r[0], virtualToken: r[1], target: r[5], vault: lc(r[14]), graduated: r[12], maxBuy: r[6], buyTax: Number(r[7]), sellTax: Number(r[8])};
}

/** memeko tokens by ticker, from the launches read off the chain. */
export async function searchMemeko(db: D1Database, sym: string): Promise<{address: string; name: string; symbol: string}[]> {
  const r = await db.prepare("SELECT address, name, symbol FROM tokens WHERE memeko = 1 AND LOWER(symbol) = LOWER(?) ORDER BY launch_block LIMIT 9").bind(sym).all<{address: string; name: string; symbol: string}>();
  return r.results ?? [];
}

/** Price in CORE per token and bonding % right after a curve trade. */
export function curveNumbers(t: Pick<TokenRow, "v_eth" | "v_token" | "target">, realEth: bigint, sold: bigint): {price: number; progress: number} | null {
  if (!t.v_eth || !t.v_token || !t.target) return null;
  const left = BigInt(t.v_token) - sold;
  const target = Number(BigInt(t.target));
  if (left <= 0n || target <= 0) return null;
  return {price: Number(BigInt(t.v_eth) + realEth) / Number(left), progress: Math.min(100, (Number(realEth) / target) * 100)};
}

/** Holder count for non-memeko tokens from GeckoTerminal, cached 10 minutes. */
export function geckoHolders(db: D1Database, address: string): Promise<number | null> {
  return cached(db, `holders:${lc(address)}`, 10 * 60_000, async () => {
    const j = await getJson<{data?: {attributes?: {holders?: {count?: number}}}}>(`${GECKO}/networks/core/tokens/${lc(address)}/info`);
    const v = j?.data?.attributes?.holders?.count;
    return typeof v === "number" && v > 0 ? v : null;
  });
}

/** A token's pools on Core, from GeckoTerminal. Null when GeckoTerminal can't be reached. */
export async function geckoPools(address: string): Promise<{address: string; dex: string}[] | null> {
  const j = await getJson<{data?: {attributes?: {address?: string}; relationships?: {dex?: {data?: {id?: string}}}}[]}>(
    `${GECKO}/networks/core/tokens/${lc(address)}/pools?page=1`,
  );
  if (!j) return null;
  return (j.data ?? [])
    .map((p) => ({address: lc(p.attributes?.address ?? ""), dex: p.relationships?.dex?.data?.id ?? ""}))
    .filter((p) => /^0x[0-9a-f]{40}$/.test(p.address));
}

/** Saves a pool and reads its two coins. Pools we can't read are kept with ok = 0. */
export async function ensurePool(db: D1Database, client: PublicClient, address: string, dex: string, now = Date.now()): Promise<PoolRow> {
  address = lc(address);
  const have = await db.prepare("SELECT * FROM pools WHERE address = ?").bind(address).first<PoolRow>();
  if (have && have.token0) return have;
  let t0: string | null = null;
  let t1: string | null = null;
  {
    const r = await client
      .multicall({
        contracts: [
          {address: address as `0x${string}`, abi: pairAbi, functionName: "token0"},
          {address: address as `0x${string}`, abi: pairAbi, functionName: "token1"},
        ],
        allowFailure: true,
      })
      .catch(() => null);
    if (r && r[0].status === "success" && r[1].status === "success") {
      t0 = lc(String(r[0].result));
      t1 = lc(String(r[1].result));
    }
  }
  const ok = t0 && t1 ? 1 : 0;
  await db
    .prepare(
      `INSERT INTO pools (address, token0, token1, dex, ok, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(address) DO UPDATE SET token0 = excluded.token0, token1 = excluded.token1, dex = excluded.dex, ok = excluded.ok, updated_at = excluded.updated_at`,
    )
    .bind(address, t0, t1, dex, ok, now)
    .run();
  return {address, token0: t0, token1: t1, dex, ok};
}

/** Finds the pools for a token: asks the exchanges on the chain, then adds every pool GeckoTerminal knows. */
export async function refreshPools(db: D1Database, client: PublicClient, token: string, now = Date.now()): Promise<number> {
  token = lc(token);
  const row = await getToken(db, token);
  if (row?.pair) await ensurePool(db, client, row.pair, GRAD_DEX, now);
  const [onChain, gecko] = await Promise.all([chainPairs(client, token).catch(() => null), geckoPools(token)]);
  const seen = new Set<string>();
  for (const p of [...(onChain ?? []), ...(gecko ?? []).slice(0, 20)]) {
    if (seen.has(p.address)) continue;
    seen.add(p.address);
    await ensurePool(db, client, p.address, p.dex, now);
  }
  // Always noted, so one token GeckoTerminal can't answer for never holds up the others.
  const at = onChain && gecko ? now : now - POOL_REFRESH_MS + POOL_RETRY_MS;
  await db.prepare("INSERT INTO pool_scans (token, scanned_at) VALUES (?, ?) ON CONFLICT(token) DO UPDATE SET scanned_at = excluded.scanned_at").bind(token, at).run();
  const n = await db.prepare("SELECT COUNT(*) AS n FROM pools WHERE ok = 1 AND (token0 = ? OR token1 = ?)").bind(token, token).first<{n: number}>();
  return n?.n ?? 0;
}

export const dexName = (id: string) => DEX_NAMES[id] ?? (id ? id.replace(/-core$/, "") : "DEX");

/** Marks a token as a memeko launch (from the launch event or the curve contract). Never forgets what it already knows. */
export async function markMemeko(
  db: D1Database,
  t: {address: string; pair?: string | null; graduated?: boolean; virtualEth?: bigint; virtualToken?: bigint; target?: bigint; vault?: string; block?: number},
) {
  await db
    .prepare(
      `INSERT INTO tokens (address, memeko, pair, graduated, v_eth, v_token, target, vault, launch_block) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(address) DO UPDATE SET memeko = 1, pair = COALESCE(excluded.pair, tokens.pair),
       graduated = MAX(tokens.graduated, excluded.graduated),
       v_eth = COALESCE(excluded.v_eth, tokens.v_eth), v_token = COALESCE(excluded.v_token, tokens.v_token),
       target = COALESCE(excluded.target, tokens.target), vault = COALESCE(excluded.vault, tokens.vault),
       launch_block = COALESCE(excluded.launch_block, tokens.launch_block)`,
    )
    .bind(lc(t.address), t.pair ? lc(t.pair) : null, t.graduated ? 1 : 0, t.virtualEth?.toString() ?? null, t.virtualToken?.toString() ?? null, t.target?.toString() ?? null, t.vault ?? null, t.block ?? null)
    .run();
}
