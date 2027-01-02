// The owner's buttons in /admin: refresh, the latest activity, and putting RoadsterPairSwap on Core from their own wallet.
import {short} from "../format";
import {activityView, adminView} from "./admin";
import {broadcast, PAIR_SWAP, receipt, sign, withLock} from "./engine";
import {visit} from "./nav";
import {PAIR_DEPLOY} from "./pairdeploy";
import {show, type Deps} from "./screen";
import {clearPending, TradeError, type TradeUser} from "./store";
import * as ui from "./ui";

/* eslint-disable @typescript-eslint/no-explicit-any */
const FOOT = [ui.BACK, ui.MENU_BTN];

/** Every button that starts with "t:ad". The caller has checked that it is the owner. */
export async function onAdminTap(d: Deps, u: TradeUser, data: string, on: any): Promise<unknown> {
  await clearPending(d.db, Number(u.user_id));
  if (data === "t:adp2") return deploy(d, u, on);
  await visit(d.db, u.user_id, data === "t:adp" || data === "t:ada" ? data : "t:adm");
  if (data === "t:adp") return askDeploy(d, u, on);
  if (data === "t:ada") return activityView(d, u.user_id, on);
  return adminView(d, u.user_id, on);
}

const isLive = async (d: Deps) => ((await d.client.getCode({address: PAIR_SWAP})) ?? "0x") !== "0x";
const LIVE = `🔗 <b>BOW, NEKO and USDT pairs are on</b> ✅\nEveryone can buy and sell these memeko tokens with CORE here.\n\nContract:\n<code>${PAIR_SWAP}</code>`;

async function askDeploy(d: Deps, u: TradeUser, on?: any) {
  if (await isLive(d)) return show(d, u.user_id, on, LIVE, {inline_keyboard: [FOOT]});
  const [gas, price, bal] = await Promise.all([d.client.estimateGas({account: u.address, to: PAIR_DEPLOY.to, data: PAIR_DEPLOY.data}), d.client.getGasPrice(), d.client.getBalance({address: u.address})]);
  // The network holds back the most it could cost; what isn't used stays in the wallet.
  const most = (gas * price * 145n) / 100n;
  const enough = bal >= most;
  const text = [
    "🔗 <b>Switch on BOW, NEKO and USDT pairs?</b>",
    "This puts one small contract on Core. The bot then buys and sells these memeko tokens with CORE. It has no owner and keeps no money. You do this once.",
    "",
    `👛 Paid by: ${ui.walletName(u.n)} (${short(u.address)}), which has ${ui.core(bal)}`,
    `⛽ Cost: about <b>${ui.core((gas * price * 11n) / 10n)}</b>`,
    ...(enough ? [] : ["", `⚠️ Not enough CORE in this wallet. Add ${ui.core(most)}, or pick another wallet in 👛 Wallet.`]),
  ].join("\n");
  return show(d, u.user_id, on, text, {inline_keyboard: [...(enough ? [[{text: "✅ Yes, switch it on", callback_data: "t:adp2"}]] : []), FOOT]});
}

async function deploy(d: Deps, u: TradeUser, on?: any): Promise<unknown> {
  const me = u.user_id;
  return withLock<unknown>(
    d.db,
    me,
    async () => {
      if (!(await isLive(d))) {
        await show(d, me, on, "⏳ Putting the contract on Core…", {inline_keyboard: []});
        const tx = await sign(d, u, {to: PAIR_DEPLOY.to, data: PAIR_DEPLOY.data});
        if (!(await broadcast(d.client, tx.raw))) throw new TradeError("The network refused this. Check that the wallet has enough CORE, then try again.");
        const r = await receipt(d.client, tx.hash, 40_000);
        if (r && r.status !== "success") throw new TradeError("This didn't go through on Core. Please try again.");
        if (!r && !(await isLive(d))) return show(d, me, on, "⏳ Core is taking longer than usual. Check again in a minute.", {inline_keyboard: [[{text: "🔄 Check again", callback_data: "t:adp"}], FOOT]});
        await verify().catch((e) => console.log("verify pairs", String((e as Error)?.message ?? e).slice(0, 200)));
      }
      return show(d, me, on, LIVE, {inline_keyboard: [FOOT]});
    },
    () => d.tg.send(me, "Another order of yours is still running. Try again in a minute.", {reply_markup: ui.backOnly}),
  );
}

/** Shows the contract's source on the explorer. Trading doesn't wait for it, or need it. */
async function verify(): Promise<void> {
  const src = await fetch("https://roadsterx.site/tools/abi/RoadsterPairSwap.input.json");
  if (!src.ok) throw new Error(`source ${src.status}`);
  const r = await fetch(`https://sourcify.dev/server/v2/verify/1116/${PAIR_SWAP}`, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({stdJsonInput: await src.json(), compilerVersion: PAIR_DEPLOY.compiler, contractIdentifier: PAIR_DEPLOY.contract})});
  if (!r.ok && r.status !== 409) throw new Error(`sourcify ${r.status}`);
}
