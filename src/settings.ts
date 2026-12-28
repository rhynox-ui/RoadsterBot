// Every per-token setting in one place: used by the buttons (private chat) and the group commands.
import {esc, MAX_LINKS, money, readLinks, type Link, type Watch} from "./format";

export {readLinks};

export type Kind = "usd" | "usdMin1" | "toggle" | "emoji" | "source" | "links";

export interface Field {
  col: keyof Watch;
  kind: Kind;
  label: string;
  /** What to send when the bot asks for it. */
  prompt: string;
}

export const FIELDS = {
  minbuy: {col: "min_usd", kind: "usd", label: "Min buy", prompt: "Send the minimum buy in dollars, like <code>15</code>. Send <code>0</code> to post every buy."},
  step: {col: "step_usd", kind: "usdMin1", label: "Step ($ per emoji)", prompt: "Send the dollars per emoji, like <code>20</code>."},
  whale: {col: "whale_usd", kind: "usd", label: "Whale size", prompt: "Send the whale size in dollars, like <code>1000</code>. Send <code>off</code> for no whale header."},
  minmcap: {col: "min_mcap", kind: "usd", label: "Min market cap", prompt: "Only post buys when the market cap is at least this, like <code>10000</code>. Send <code>off</code> for no limit."},
  maxmcap: {col: "max_mcap", kind: "usd", label: "Max market cap", prompt: "Only post buys while the market cap is at most this, like <code>1000000</code>. Send <code>off</code> for no limit."},
  emoji: {col: "emoji", kind: "emoji", label: "Emoji", prompt: "Send the emoji for the buy bar, like 🟢 or 🔥 (up to 3)."},
  sells: {col: "sells", kind: "toggle", label: "Sell alerts", prompt: "Send <code>on</code> or <code>off</code>."},
  price: {col: "show_price", kind: "toggle", label: "Show price", prompt: "Send <code>on</code> or <code>off</code>."},
  mcap: {col: "show_mcap", kind: "toggle", label: "Show market cap", prompt: "Send <code>on</code> or <code>off</code>."},
  holders: {col: "show_holders", kind: "toggle", label: "Show holders", prompt: "Send <code>on</code> or <code>off</code>."},
  mev: {col: "ignore_mev", kind: "toggle", label: "Ignore MEV bots", prompt: "Send <code>on</code> to skip bot buys that are sold in the same block, <code>off</code> to post them."},
  source: {col: "source", kind: "source", label: "Which buys", prompt: "Send <code>all</code> (curve + DEX), <code>curve</code> (before graduation) or <code>dex</code> (DEX pools)."},
  buttons: {
    col: "links",
    kind: "links",
    label: "Custom buttons",
    prompt: "Send up to 6 buttons, one per line, like:\n<code>Website - https://roadsterx.site</code>\n<code>Telegram - https://t.me/yourgroup</code>\nSend <code>off</code> to remove them.",
  },
} satisfies Record<string, Field>;

export type FieldKey = keyof typeof FIELDS;
export const isField = (k: string): k is FieldKey => Object.prototype.hasOwnProperty.call(FIELDS, k);


export function parseLinks(text: string, max = 3): Link[] | null {
  const out: Link[] = [];
  for (const line of text.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const m = /^(.{1,30}?)\s*[-|:]\s*(https:\/\/\S{3,200})$/.exec(line);
    if (!m) return null;
    try {
      new URL(m[2]);
    } catch {
      return null;
    }
    out.push({text: m[1].trim(), url: m[2]});
  }
  return out.length >= 1 && out.length <= max ? out : null;
}

const ON = /^(on|yes|true|1|enable|enabled)$/i;
const OFF = /^(off|no|false|0|disable|disabled|none)$/i;

/** Checks a typed value. Returns the value to save and how to show it, or null if it's not valid. */
export function parseValue(key: FieldKey, raw: string): {value: string | number; shown: string} | null {
  const f: Field = FIELDS[key];
  const text = raw.trim();
  switch (f.kind) {
    case "toggle":
      if (ON.test(text)) return {value: 1, shown: "on"};
      if (OFF.test(text)) return {value: 0, shown: "off"};
      return null;
    case "usd":
    case "usdMin1": {
      if (f.kind === "usd" && OFF.test(text)) return {value: 0, shown: "off"};
      const v = Number(text.replace(/^\$/, "").replace(/,/g, "").replace(/k$/i, "e3").replace(/m$/i, "e6"));
      if (!Number.isFinite(v) || v < 0 || v > 1e12) return null;
      if (f.kind === "usdMin1" && v < 1) return null;
      return {value: v, shown: v === 0 ? "off" : money(v)};
    }
    case "emoji": {
      const e = text.replace(/\s+/g, "");
      // Emoji only: no letters, digits or HTML characters, at most 3 emoji.
      if (!e || /[<>&a-zA-Z0-9]/.test(e)) return null;
      const n = [...new Intl.Segmenter("en", {granularity: "grapheme"}).segment(e)].length;
      if (n > 3) return null;
      return {value: e, shown: e};
    }
    case "source": {
      const v = text.toLowerCase();
      if (v === "all" || v === "curve" || v === "dex") return {value: v, shown: SOURCE_LABEL[v]};
      return null;
    }
    case "links": {
      if (OFF.test(text)) return {value: "[]", shown: "removed"};
      const l = parseLinks(text, MAX_LINKS);
      return l ? {value: JSON.stringify(l), shown: l.map((x) => esc(x.text)).join(", ")} : null;
    }
  }
}

export const SOURCE_LABEL: Record<string, string> = {all: "Curve + DEX", curve: "Curve only", dex: "DEX only"};

const onOff = (v: number) => (v ? "on" : "off");
const usdOrOff = (v: number) => (v > 0 ? money(v) : "off");

/** One line per setting, for /settings and the private menu. */
export function describe(w: Watch): string[] {
  return [
    `Min buy: ${usdOrOff(w.min_usd)}`,
    `Emoji: ${w.emoji} · Step: ${money(w.step_usd)} per emoji`,
    `Whale: ${usdOrOff(w.whale_usd)}`,
    `Market cap: min ${usdOrOff(w.min_mcap)} · max ${usdOrOff(w.max_mcap)}`,
    `Which buys: ${SOURCE_LABEL[w.source] ?? "Curve + DEX"}`,
    `Sells: ${onOff(w.sells)} · Ignore MEV bots: ${onOff(w.ignore_mev)}`,
    `Show: price ${onOff(w.show_price)} · mcap ${onOff(w.show_mcap)} · holders ${onOff(w.show_holders)}`,
    `Media: ${w.media_id ? w.media_type : "none"} · Buttons: ${readLinks(w).length || "none"}`,
    `Status: ${w.paused ? "⏸ paused" : "🟢 on"}`,
  ];
}
