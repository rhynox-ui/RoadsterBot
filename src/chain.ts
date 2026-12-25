// Core chain facts, RPC client and the events the bot reads.
import {createPublicClient, defineChain, fallback, http, parseAbi, toEventSelector, type PublicClient} from "viem";

export const CHAIN_ID = 1116;
export const EXPLORER = "https://scan.coredao.org";
export const PUBLIC_RPC = "https://rpc.coredao.org";
/** Free public Core RPCs, in this order. Your own RPC (optional) goes first. */
export const PUBLIC_RPCS = [PUBLIC_RPC, "https://core.drpc.org", "https://1rpc.io/core"];
export const WCORE = "0x40375c92d9faf44d2f9db9bd9ba41a3317a2404f";
export const USDT = "0x900101d06a7426441ae63e9ab3b9b0f63be145f1";
export const USDC = "0xa4151b2b3e269645181dccf2d426ce75fcbdeca9";
/** Coins counted as one dollar. */
export const STABLES: readonly string[] = [USDT, USDC];
/** ArcherSwap WCORE/USDT pool: token0 = WCORE (18 decimals), token1 = USDT (6). Used for the CORE dollar price. */
export const CORE_USD_PAIR = "0xd24f5b6fa3064022a07c0d5dbe875a0e1afb4354";
export const ZERO = "0x0000000000000000000000000000000000000000";
export const DEAD = "0x000000000000000000000000000000000000dead";

/** Uniswap v2 style exchanges the bot asks directly (no price website needed). memeko tokens graduate to ArcherSwap's new factory. */
export const FACTORIES: readonly {address: `0x${string}`; dex: string}[] = [
  {address: "0x01f5d30d9a680b2f806949b3214e9fc5f29490da", dex: "archerswap-new"},
  {address: "0xe0b8838e8d73ff1ca193e8cc2bc0ebf7cf86f620", dex: "archerswap"},
  {address: "0x326ee96748e7dcc04be1ef8f4e4f6bdd54048932", dex: "shadowswap"},
  {address: "0x9e6d21e759a7a288b80eef94e4737d313d31c13f", dex: "icecreamswap-core"},
];
/** The dex id saved for a graduated memeko token's own pool. */
export const GRAD_DEX = FACTORIES[0].dex;

export const core = defineChain({
  id: CHAIN_ID,
  name: "Core",
  nativeCurrency: {name: "Core", symbol: "CORE", decimals: 18},
  rpcUrls: {default: {http: [PUBLIC_RPC]}},
  blockExplorers: {default: {name: "CoreScan", url: EXPLORER}},
  contracts: {multicall3: {address: "0xcA11bde05977b3631167028862bE2a173976CA11"}},
});

/** Your own RPC first (when set), then the free public ones. */
export const rpcUrls = (main?: string) => (main?.trim() ? [main.trim(), ...PUBLIC_RPCS.filter((u) => u !== main.trim())] : [...PUBLIC_RPCS]);

export function publicClient(main?: string): PublicClient {
  return createPublicClient({
    chain: core,
    transport: fallback(rpcUrls(main).map((u) => http(u, {timeout: 15_000, retryCount: 1}))),
    batch: {multicall: true},
  }) as PublicClient;
}

/** memeko's bonding curve on Core (verified as MemekoBondingCurve). It says "eth" for CORE. */
export const curveAbi = parseAbi([
  "event TokensPurchased(address indexed token, address indexed buyer, uint256 ethIn, uint256 tokensOut, uint256 platformFee, uint256 tax, uint256 buybackEth, uint256 tokensBurned, uint256 realEthReserve, uint256 tokensSold)",
  "event TokensSold(address indexed token, address indexed seller, uint256 tokensIn, uint256 ethOut, uint256 platformFee, uint256 tax, uint256 buybackEth, uint256 tokensBurned, uint256 realEthReserve, uint256 tokensSold)",
  "event CurveInitialized(address indexed token, address indexed creator, address indexed vault, uint256 virtualEthReserve, uint256 virtualTokenReserve, uint256 graduationEthTarget, uint256 maxBuyLimit, uint16 platformFeeBps, uint16 buyTaxBps, uint16 sellTaxBps, uint16 buybackBps, uint16 dividendsBps)",
  "event TokenGraduated(address indexed token, address indexed pair, uint256 ethLiquidity, uint256 tokenLiquidity, uint256 tokensBurned, uint256 lpBurned)",
]);
export const curveViewAbi = parseAbi([
  "function curves(address) view returns (uint256 virtualEth, uint256 virtualToken, uint256 realEth, uint256 tokensSold, uint256 tokensBurned, uint256 target, uint256 maxBuy, uint16 buyTaxBps, uint16 sellTaxBps, uint16 platformFeeBps, uint16 buybackBps, uint16 dividendsBps, bool graduated, address creator, address vault, uint256 curveSupply)",
]);
export const factoryAbi = parseAbi(["function getPair(address, address) view returns (address)"]);
/** Uniswap v2 style (ArcherSwap, ShadowSwap, IceCreamSwap, SushiSwap v2 …). */
export const swapV2Abi = parseAbi([
  "event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)",
]);
/** Solidly / Velodrome v2 style (Viridian and others). */
export const swapVeloAbi = parseAbi([
  "event Swap(address indexed sender, address indexed to, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out)",
]);
/** Uniswap v3 style (SushiSwap v3, IceCreamSwap v3, COREx …). */
export const swapV3Abi = parseAbi([
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
]);
/** PancakeSwap v3 style: the same, with two fee numbers at the end. */
export const swapCakeV3Abi = parseAbi([
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint128 protocolFeesToken0, uint128 protocolFeesToken1)",
]);
export const erc20Abi = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);
export const pairAbi = parseAbi([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function getReserves() view returns (uint112, uint112, uint32)",
]);

export const TOPIC = {
  bought: toEventSelector(curveAbi[0]),
  sold: toEventSelector(curveAbi[1]),
  launched: toEventSelector(curveAbi[2]),
  graduated: toEventSelector(curveAbi[3]),
  swapV2: toEventSelector(swapV2Abi[0]),
  swapVelo: toEventSelector(swapVeloAbi[0]),
  swapV3: toEventSelector(swapV3Abi[0]),
  swapCakeV3: toEventSelector(swapCakeV3Abi[0]),
  transfer: "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
} as const;

export const addressUrl = (a: string) => `${EXPLORER}/address/${a}`;
export const txUrl = (h: string) => `${EXPLORER}/tx/${h}`;
export const isAddress = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s);
