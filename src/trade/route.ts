// Who answers a private message. One place, one answer, so features can't take each other's messages:
//   1. A command always means the same thing, and ends any question that was open.
//   2. Otherwise the newest open question gets the message (only one can be open: opening one closes the other).
//   3. Otherwise a token (address, link or $TICKER) opens its trading card.
//   4. Anything else gets a short hint with the menu. Nothing is left without an answer.
import {parseAbi, type PublicClient} from "viem";
import {USDC, USDT, WCORE} from "../chain";
import {SHADOW_WCORE} from "./engine";
import type {Pending} from "./store";

export type Route =
  | {to: "home"; ref?: string}
  | {to: "help" | "admin" | "answer" | "group" | "grouponly" | "unknown"}
  | {to: "screen"; cmd: string}
  | {to: "token"; ref: Ref};
/** What a message points at. A pool link needs one more look to find its token. */
export type Ref = {address: string; pool?: boolean} | {ticker: string};

/** Trading's own commands. */
export const SCREENS = new Set(["trade", "buy", "positions", "wallet", "withdraw", "distribute", "referral", "fleet", "autobuy"]);
/** Commands that open the group side, or belong to nobody in particular, also in private. */
const SHARED = new Set(["add", "settings", "leaderboard"]);

/** BOW and NEKO. */
const PAIRED_WITH = new Set(["0x1a639e150d2210a4be4a5f0857a9151b241e7ae4", "0x63f571ef782f5cb558455d52bd6931877b2702ef"]);

/** The one token in a text: an address, or a link to it (memeko, CoreScan, GeckoTerminal, DexScreener…). */
export function tokenIn(text: string): {address: string; pool?: boolean} | null {
  const found = new Set((text.match(/(?<![0-9a-zA-Z])0x[0-9a-fA-F]{40}(?![0-9a-zA-Z])/g) ?? []).map((a) => a.toLowerCase()));
  if (found.size !== 1) return null;
  const address = [...found][0];
  return /geckoterminal\.com\/[^/\s]+\/pools\/|dexscreener\.com\//i.test(text) ? {address, pool: true} : {address};
}
const poolAbi = parseAbi(["function token0() view returns (address)", "function token1() view returns (address)"]);
const PAID_WITH: ReadonlySet<string> = new Set([WCORE, SHADOW_WCORE, USDT, USDC]);
/** Exchange links name the pool: this gives the token traded in it. The address itself when it isn't a pool. */
export async function poolToken(client: PublicClient, address: string): Promise<string> {
  const side = (f: "token0" | "token1") => client.readContract({address: address as `0x${string}`, abi: poolAbi, functionName: f}).then((x) => x.toLowerCase(), () => null);
  const [a, b] = await Promise.all([side("token0"), side("token1")]);
  if (!a || !b) return address;
  // A pool of a memeko pair token: BOW or NEKO is what it is paid with, unless the other side is CORE or dollars.
  return PAID_WITH.has(a) || (PAIRED_WITH.has(a) && !PAID_WITH.has(b)) ? b : a;
}
export const tickerIn = (text: string) => /^\$([A-Za-z0-9_.-]{1,24})$/.exec(text.trim())?.[1] ?? null;

export function privateRoute(i: {cmd: string | null; args: string[]; text: string; step: string | null; pending: Pending | null; groupCommands: ReadonlySet<string>}): Route {
  const ref = tokenIn(i.text);
  if (i.cmd) {
    if (i.cmd === "start") {
      if (!i.args.length) return {to: "home"};
      const b = /^b_(0x[0-9a-fA-F]{40})$/.exec(i.args[0])?.[1];
      const r = /^r_([0-9a-f]{10})$/.exec(i.args[0])?.[1];
      if (r) return {to: "home", ref: r};
      return b ? {to: "token", ref: {address: b.toLowerCase()}} : {to: "group"};
    }
    if (i.cmd === "help") return {to: "help"};
    if (i.cmd === "admin") return {to: "admin"};
    if (SCREENS.has(i.cmd)) {
      const ticker = tickerIn(i.args[0] ?? "");
      const token = i.cmd === "trade" || i.cmd === "buy" ? (ref ?? (ticker ? {ticker} : null)) : null;
      return token ? {to: "token", ref: token} : {to: "screen", cmd: i.cmd};
    }
    if (SHARED.has(i.cmd)) return {to: "group"};
    return {to: i.groupCommands.has(i.cmd) ? "grouponly" : "unknown"};
  }
  // Asked for a number and got a token: they moved on to that token. Asked where to withdraw: the address is the answer.
  if (i.pending) return ref && (i.pending.t === "amount" || i.pending.t === "slippage" || i.pending.t === "ca" || i.pending.t === "fleetamt" || i.pending.t === "fleetslip" || i.pending.t === "fleeteach" || i.pending.t === "fleetshare" || i.pending.t.startsWith("auto")) ? {to: "token", ref} : {to: "answer"};
  // Group setup is waiting. It wants the token itself ("ca"), or text that can hold links ("buttons").
  if (i.step) return ref && i.step !== "ca" && i.step !== "buttons" ? {to: "token", ref} : {to: "group"};
  if (ref) return {to: "token", ref};
  const ticker = tickerIn(i.text);
  return ticker ? {to: "token", ref: {ticker}} : {to: "unknown"};
}
