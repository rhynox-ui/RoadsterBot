// "⬅️ Back": remembers which pages a person came through, so Back opens the one before. Only pages are remembered, never
// an action, so going back can't buy, sell or send anything.
import {getMeta, setMeta} from "../db";

const key = (user: string) => `nav:${user}`;
/** The same page with another choice on it (amount, wallet, token) is still one page. */
const family = (data: string) => data.replace(/^t:([of]):[0-9a-f]{40}:.*$/, "t:$1:").replace(/^t:(wc|wl|fn|fl|kx):.*$/, "t:$1").replace(/^t:fd\d+(?::[0-9a-f]{40})?$/, "t:fd").replace(/^t:fm.*$/, "t:fm").replace(/^t:fv$/, "t:fb").replace(/^t:d(?:[asw]|n:\d+)$/, "t:dn");
/** These send a new message; all others change the one with the button. */
const SENDS = /^t:(wd|wc:.*|fs|fn:.*|fb|fv|fd|buy|wi|o:.*|alerts)$/;
export const sendsNew = (data: string) => SENDS.test(data);

async function trail(db: D1Database, user: string): Promise<string[]> {
  const v = (await getMeta(db, key(user)))?.value;
  return v ? (JSON.parse(v) as string[]) : ["t:menu"];
}

/** Called by every page as it is shown. A page that was open before cuts the way back to there, so Back never goes in circles. */
export async function visit(db: D1Database, user: string, data: string): Promise<void> {
  const old = await trail(db, user);
  const at = data === "t:menu" ? 0 : old.findIndex((p) => family(p) === family(data));
  const next = [...(at < 0 ? old : old.slice(0, at)), data];
  const cut = next.length > 12 ? ["t:menu", ...next.slice(-11)] : next;
  if (cut.join() !== old.join()) await setMeta(db, key(user), JSON.stringify(cut));
}

/** The page to open: the one before (`t:back`), or the newest again (`t:re`, from a question that isn't a page itself). */
export async function backTo(db: D1Database, user: string, again: boolean): Promise<string> {
  const t = await trail(db, user);
  return (again ? t.at(-1) : t.at(-2)) ?? "t:menu";
}
