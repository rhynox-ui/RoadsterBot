// Builds the Telegram alert. Pure, so it's fully tested.
import {addressUrl, txUrl} from "./chain";

export interface Watch {
  id: number;
  chat_id: string;
  token: string; // address or '*'
  symbol: string;
  min_usd: number;
  whale_usd: number;
  emoji: string;
  step_usd: number;
  media_type: string | null;
  media_id: string | null;
  sells: number;
  source: "all" | "curve" | "dex";
  paused: number;
  show_price: number;
  show_mcap: number;
  show_holders: number;
  ignore_mev: number;
  min_mcap: number;
  max_mcap: number;
  /** JSON list of up to 3 custom buttons [{text, url}]. */
  links: string;
}

export interface Alert {
  symbol: string;
  name: string;
  token: string;
  isBuy: boolean;
  usd: number | null;
  quoteAmount: number;
  quoteSymbol: string;
  tokenAmount: number;
  trader: string;
  tx: string;
  /** Token price in dollars. */
  priceUsd: number | null;
  mcapUsd: number | null;
  holders: number | null;
  source: "curve" | "dex";
  /** Bonding progress 0–100 for curve trades. */
  progress: number | null;
  dex: string;
  memeko: boolean;
  pool: string;
  site: string;
}

export const MAX_EMOJI = 60;

export interface Link {
  text: string;
  url: string;
}

/** The chat's custom buttons (only https links, at most 3). */
export function readLinks(w: Pick<Watch, "links">): Link[] {
  try {
    const v = JSON.parse(w.links || "[]");
    return Array.isArray(v) ? v.filter((l) => typeof l?.text === "string" && typeof l?.url === "string" && l.url.startsWith("https://")).slice(0, 3) : [];
  } catch {
    return [];
  }
}

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function money(v: number): string {
  if (!Number.isFinite(v)) return "$0";
  if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e4) return `$${Math.round(v).toLocaleString("en-US")}`;
  if (v >= 1) return `$${v.toLocaleString("en-US", {minimumFractionDigits: 2, maximumFractionDigits: 2})}`;
  if (v <= 0) return "$0";
  // Small prices: 3 significant digits, never "e-7".
  const d = Math.min(20, Math.max(2, 2 - Math.floor(Math.log10(v))));
  return `$${v.toFixed(d)}`;
}

export function amount(v: number): string {
  if (!Number.isFinite(v)) return "0";
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1000) return Math.round(v).toLocaleString("en-US");
  if (v >= 1) return v.toLocaleString("en-US", {maximumFractionDigits: 2});
  if (v === 0) return "0";
  return v.toPrecision(3);
}

/** How many emojis: one per `step` dollars, at least 1, at most MAX_EMOJI. */
export function emojiCount(usd: number | null, step: number): number {
  if (usd === null || !(step > 0)) return 1;
  return Math.max(1, Math.min(MAX_EMOJI, Math.floor(usd / step)));
}

export function tier(usd: number | null, whaleUsd: number): string {
  if (usd === null) return "";
  if (!(whaleUsd > 0)) whaleUsd = 1000; // whale header off: sizes still use $1,000
  if (usd >= whaleUsd) return "🐋 Whale";
  if (usd >= whaleUsd / 2) return "🦈 Shark";
  if (usd >= whaleUsd / 10) return "🐬 Dolphin";
  if (usd >= whaleUsd / 50) return "🐟 Fish";
  return "🦐 Shrimp";
}

/** True when this trade should be posted for this watch (the filters). */
export function passes(
  w: Watch,
  t: {isBuy: boolean; usd: number | null; source: "curve" | "dex"; mcap?: number | null; mev?: boolean},
): boolean {
  if (w.paused) return false;
  if (!t.isBuy && !w.sells) return false;
  if (w.source !== "all" && w.source !== t.source) return false;
  if (w.min_usd > 0 && (t.usd === null || t.usd < w.min_usd)) return false;
  if (w.ignore_mev && t.mev) return false;
  // Market-cap limits only apply once the market cap is known (undefined = not checked yet).
  if (t.mcap !== undefined) {
    if (w.min_mcap > 0 && (t.mcap === null || t.mcap < w.min_mcap)) return false;
    if (w.max_mcap > 0 && (t.mcap === null || t.mcap > w.max_mcap)) return false;
  }
  return true;
}

export function buyUrl(a: Pick<Alert, "memeko" | "token" | "pool" | "site">): string {
  return a.memeko ? `${a.site}/token/${a.token}/` : `https://www.geckoterminal.com/core/pools/${a.pool}`;
}

export function chartUrl(a: Pick<Alert, "memeko" | "token" | "pool" | "site" | "source">): string {
  if (a.memeko && a.source === "curve") return `${a.site}/token/${a.token}/`;
  return `https://www.geckoterminal.com/core/pools/${a.pool}`;
}

export function caption(a: Alert, w: Watch): string {
  const whale = a.isBuy && a.usd !== null && w.whale_usd > 0 && a.usd >= w.whale_usd;
  const emoji = a.isBuy ? w.emoji || "🟢" : "🔴";
  const sym = esc(a.symbol || "TOKEN");
  const lines: string[] = [];
  if (whale) lines.push("🐋 <b>WHALE BUY</b> 🐋", "");
  lines.push(`<b>$${sym} ${a.isBuy ? "Buy" : "Sell"}!</b>`);
  lines.push(emoji.repeat(emojiCount(a.usd, w.step_usd)));
  lines.push("");
  const usd = a.usd === null ? "" : `${money(a.usd)} `;
  lines.push(`💵 ${usd}(${amount(a.quoteAmount)} ${esc(a.quoteSymbol)})`);
  lines.push(`🪙 ${amount(a.tokenAmount)} ${sym}`);
  const t = a.isBuy ? tier(a.usd, w.whale_usd) : "";
  lines.push(`👤 <a href="${addressUrl(a.trader)}">${short(a.trader)}</a>${t ? ` · ${t}` : ""} | <a href="${txUrl(a.tx)}">TX</a>`);
  if (w.show_price && a.priceUsd !== null) lines.push(`💲 Price ${money(a.priceUsd)}`);
  if (w.show_mcap && a.mcapUsd !== null) lines.push(`📊 MCap ${money(a.mcapUsd)}`);
  if (w.show_holders && a.holders !== null) lines.push(`👥 Holders ${a.holders.toLocaleString("en-US")}`);
  if (a.source === "curve") {
    lines.push(`🏁 Bonding ${a.progress === null ? "curve" : `${Math.min(100, a.progress).toFixed(1)}%`}`);
  } else {
    lines.push(`🔄 ${esc(a.dex || "DEX")}${a.memeko ? " · 🎓 Graduated" : ""}`);
  }
  lines.push("");
  lines.push(`CA: <code>${a.token}</code>`);
  return lines.join("\n");
}

export type Button = {text: string; url: string} | {text: string; copy_text: {text: string}};

export function buttons(a: Alert, w?: Pick<Watch, "links">): {inline_keyboard: Button[][]} {
  const sym = a.symbol || "TOKEN";
  const rows: Button[][] = [
    [
      {text: `Buy $${sym}`, url: buyUrl(a)},
      {text: "Chart", url: chartUrl(a)},
    ],
    [{text: "Copy CA", copy_text: {text: a.token}}],
  ];
  const custom = w ? readLinks(w) : [];
  if (custom.length) rows.push(custom.map((l) => ({text: l.text, url: l.url})));
  return {inline_keyboard: rows};
}
