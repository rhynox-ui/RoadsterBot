// What the token card shows: price, market cap, links and the logo. The price comes from the chain or memeko;
// anything missing is left out, and trading never waits for a website.
import {cached, setMeta} from "../db";
import type {Env} from "../env";
import {coreUsd, ensureToken} from "../market";
import type {Telegram} from "../telegram";
import {quote, type TradeDeps} from "./engine";
import {identiconPng} from "./icon";

const MEMEKO_API = "https://core-api.memeko.fun/api";
const ROADSTER_LOGO = "https://roadsterx.site/api/token-logo";
const GECKO = "https://api.geckoterminal.com/api/v2";

export interface Info {
  address: string;
  name: string;
  symbol: string;
  decimals: number;
  memeko: boolean;
  /** Bonding %, only while on memeko's curve. */
  bonding: number | null;
  priceUsd: number | null;
  mcap: number | null;
  liq: number | null;
  change: number | null;
  vol: number | null;
  holders: number | null;
  image: string | null;
  links: {text: string; url: string}[];
}

async function json(url: string, headers: Record<string, string> = {}): Promise<any> {
  try {
    const r = await fetch(url, {headers: {accept: "application/json", ...headers}, signal: AbortSignal.timeout(6000)});
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

const num = (v: unknown): number | null => {
  const n = v === null || v === undefined || v === "" ? NaN : Number(v);
  return Number.isFinite(n) ? n : null;
};
/** Only plain https links go into the card. */
export function safeUrl(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 300) return null;
  try {
    const u = new URL(v.trim());
    return u.protocol === "https:" && !u.username ? u.href : null;
  } catch {
    return null;
  }
}

type Extra = Pick<Info, "bonding" | "priceUsd" | "mcap" | "liq" | "change" | "vol" | "holders" | "image" | "links" | "memeko">;

async function memeko(address: string): Promise<Extra | null> {
  const j = await json(`${MEMEKO_API}/tokens/${address}`);
  if (!j?.market || String(j.address).toLowerCase() !== address) return null;
  const m = j.market;
  const links = [["Website", j.websiteUrl], ["X", j.twitterUrl], ["Telegram", j.telegramUrl]].map(([text, u]) => ({text: String(text), url: safeUrl(u)})).filter((l): l is {text: string; url: string} => l.url !== null);
  return {memeko: true, bonding: m.isGraduated ? null : num(m.bondingProgress), priceUsd: num(m.priceUsd), mcap: num(m.marketCapUsd), liq: num(m.liquidityUsd), change: num(m.change24h), vol: num(m.volume24hUsd), holders: num(m.holderCount), image: safeUrl(j.imageUrl), links};
}

/** memeko tokens of the BOW, NEKO and USDT pairs with this ticker. The bot's own list has the CORE ones only. */
export async function searchPairs(sym: string): Promise<{address: string; name: string; symbol: string}[]> {
  const j = await json(`${MEMEKO_API}/tokens?limit=50&search=${encodeURIComponent(sym)}`);
  return (Array.isArray(j?.tokens) ? j.tokens : [])
    .filter((t: any) => /^0x[0-9a-fA-F]{40}$/.test(t?.address) && t.pairedAsset && t.pairedAsset !== "CORE" && String(t.symbol).toLowerCase() === sym.toLowerCase())
    .map((t: any) => ({address: t.address.toLowerCase(), name: String(t.name ?? ""), symbol: String(t.symbol)}));
}

/** GeckoTerminal's numbers: with the CoinGecko key first (its free address often refuses servers), then without. */
async function gecko(env: Env, address: string): Promise<Extra | null> {
  const path = `/networks/core/tokens/${address}?include=top_pools`;
  const key = env.COINGECKO_API?.trim();
  const j =
    (key && (await json(`https://api.coingecko.com/api/v3/onchain${path}`, {"x-cg-demo-api-key": key}))) ||
    (key && (await json(`https://pro-api.coingecko.com/api/v3/onchain${path}`, {"x-cg-pro-api-key": key}))) ||
    (await json(`${GECKO}${path}`));
  const a = j?.data?.attributes;
  if (!a) return null;
  const img = safeUrl(a.image_url);
  return {
    memeko: false, bonding: null, priceUsd: num(a.price_usd), mcap: num(a.market_cap_usd) ?? num(a.fdv_usd), liq: num(a.total_reserve_in_usd),
    change: num(j.included?.[0]?.attributes?.price_change_percentage?.h24), vol: num(a.volume_usd?.h24), holders: null, image: img && !/missing/i.test(img) ? img : null, links: [],
  };
}

/** Everything for the card. Null when the address is not a token. */
export async function tokenInfo(d: TradeDeps, address: string, fresh = false): Promise<Info | null> {
  address = address.toLowerCase();
  const t = await ensureToken(d.db, d.client, address);
  if (!t) return null;
  const x = await cached<Extra>(d.db, `trade:${address}`, fresh ? 3_000 : 20_000, async () => (await memeko(address)) ?? (await gecko(d.env, address)), d.now);
  // The chain's own price, for tokens the websites don't know.
  let priceUsd = x?.priceUsd ?? null;
  if (priceUsd === null) {
    const [q, usd] = await Promise.all([quote(d, "buy", address, 10n ** 18n).catch(() => null), coreUsd(d.db, d.client)]);
    if (q && usd) priceUsd = usd / (Number(q.out) / 10 ** t.decimals);
  }
  return {
    address, name: t.name || t.symbol || "Token", symbol: t.symbol || "TOKEN", decimals: t.decimals, memeko: x?.memeko ?? t.memeko === 1, bonding: x?.bonding ?? null, priceUsd,
    mcap: x?.mcap ?? (priceUsd === null ? null : (priceUsd * Number(t.supply)) / 10 ** t.decimals), liq: x?.liq ?? null, change: x?.change ?? null, vol: x?.vol ?? null, holders: x?.holders ?? null, image: x?.image ?? null, links: x?.links ?? [],
  };
}

/* ---------- logo ---------- */

const MAX_BYTES = 4 * 1024 * 1024;
const RETRY_MS = 6 * 3600_000;

/** The picture type from its first bytes. Anything else is not used. */
export function pictureType(b: Uint8Array): "png" | "jpg" | "webp" | "gif" | null {
  const s = String.fromCharCode(...b.slice(0, 12));
  if (s.startsWith("\x89PNG")) return "png";
  if (b[0] === 0xff && b[1] === 0xd8) return "jpg";
  if (s.startsWith("GIF8")) return "gif";
  if (s.startsWith("RIFF") && s.slice(8, 12) === "WEBP") return "webp";
  return null;
}

async function picture(url: string): Promise<{bytes: Uint8Array; ext: string} | null> {
  try {
    const r = await fetch(url, {signal: AbortSignal.timeout(6000)});
    if (!r.ok || Number(r.headers.get("content-length") ?? 0) > MAX_BYTES) return null;
    const bytes = new Uint8Array(await r.arrayBuffer());
    const ext = pictureType(bytes);
    return ext && bytes.length <= MAX_BYTES ? {bytes, ext} : null;
  } catch {
    return null;
  }
}

/**
 * Sends a card with the token's logo on top: its own picture, else one made from its address.
 * Telegram keeps the picture, so the next card for the same token is instant.
 */
export async function sendCard(d: TradeDeps & {tg: Telegram}, chatId: string, t: Pick<Info, "address" | "image">, caption: string, markup: unknown) {
  const now = d.now ?? Date.now();
  const have = await d.db.prepare("SELECT file_id, own, ts FROM trade_logos WHERE token = ?").bind(t.address).first<{file_id: string; own: number; ts: number}>();
  const extra = {chat_id: chatId, caption, parse_mode: "HTML", reply_markup: markup};
  if (have && (have.own === 1 || now - have.ts < RETRY_MS)) {
    const r = await d.tg.call<{message_id: number}>("sendPhoto", {...extra, photo: have.file_id});
    if (r.ok) return r;
  }
  const upload = async (bytes: Uint8Array, ext: string, own: number) => {
    const f = new FormData();
    f.set("chat_id", chatId);
    f.set("caption", caption);
    f.set("parse_mode", "HTML");
    f.set("reply_markup", JSON.stringify(markup));
    f.set("photo", new Blob([bytes as unknown as ArrayBuffer]), `logo.${ext}`);
    const r = await d.tg.call<{message_id: number; photo?: {file_id: string}[]}>("sendPhoto", f);
    const id = r.result?.photo?.at(-1)?.file_id;
    if (id) await d.db.prepare("INSERT INTO trade_logos (token, file_id, own, ts) VALUES (?, ?, ?, ?) ON CONFLICT(token) DO UPDATE SET file_id = excluded.file_id, own = excluded.own, ts = excluded.ts").bind(t.address, id, own, now).run();
    // Kept so a refused picture can be looked into later.
    if (!r.ok) await setMeta(d.db, "trade:logo_error", `${t.address} ${ext} ${bytes.length} ${r.description ?? ""}`.slice(0, 200));
    return r;
  };
  const pic = (t.image ? await picture(t.image) : null) ?? (await picture(`${ROADSTER_LOGO}/${t.address}`));
  if (pic) {
    const r = await upload(pic.bytes, pic.ext, 1);
    if (r.ok) return r;
  }
  const r = await upload(identiconPng(t.address), "png", 0);
  return r.ok ? r : d.tg.call<{message_id: number}>("sendMessage", {chat_id: chatId, text: caption, parse_mode: "HTML", link_preview_options: {is_disabled: true}, reply_markup: markup});
}
