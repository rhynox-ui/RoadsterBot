import assert from "node:assert/strict";
import {test} from "node:test";
import {parseEther} from "viem";
import {setMeta} from "../src/db";
import {tradeCron} from "../src/trade";
import {FEE_WALLET} from "../src/trade/engine";
import {GROUP, setup, TOKEN, USER} from "./core";

const BOSS = 77;
async function room(code: string | null = "0x01") {
  const x = setup({
    fail: (m, b) =>
      m === "getChatMember" && String(b.chat_id) === GROUP ? {ok: true, result: {status: b.user_id === BOSS ? "creator" : b.user_id === 7 ? "administrator" : "member"}}
      : m === "getChatAdministrators" ? {ok: true, result: [{status: "administrator", user: {id: 7}}, {status: "creator", user: {id: BOSS}}]}
      : null,
  });
  x.d.client.getCode = async () => { if (code === null) throw new Error("offline"); return code === "" ? undefined : code; };
  await setMeta(x.db, "news:home", GROUP);
  return x;
}
const HOUR = 3600_000;

test("/admin: the owner sees the totals, the fees that came in and the admin wallet", async () => {
  const x = await room();
  try {
    await x.fund("10");
    await x.say("/trade", 50);
    x.s.core.set(FEE_WALLET, parseEther("9"));
    const add = (id: string, side: string, status: string, core: string, fee: string, o: {fs?: string; ref?: string; rs?: string; ago?: number} = {}) =>
      x.db.prepare("INSERT INTO trades (req, user_id, side, token, symbol, status, core, fee, fee_state, ref_fee, ref_state, created_at) VALUES (?, ?, ?, ?, 'ROADSTER', ?, ?, ?, ?, ?, ?, ?)")
        .bind(id, String(USER), side, TOKEN, status, String(parseEther(core)), String(parseEther(fee)), o.fs ?? "sent", String(parseEther(o.ref ?? "0")), o.rs ?? "", Date.now() - (o.ago ?? HOUR)).run();
    await add("a", "buy", "done", "100", "1", {ref: "0.2", rs: "paid"});
    await add("b", "sell", "done", "300", "3", {ago: 72 * HOUR});
    await add("c", "sell", "done", "600", "6", {ago: 900 * HOUR});
    await add("d", "buy", "done", "50", "0.5", {fs: "due"});
    await add("e", "buy", "failed", "999", "9");
    await add("f", "withdraw", "done", "5000", "0");
    await x.say("/admin", BOSS);
    const t = x.texts().at(-1)!;
    const part = (a: string, b: string) => t.slice(t.indexOf(a), t.indexOf(b));
    assert.match(t, /People: <b>2<\/b> \(\+2 in 24 hours\)/);
    assert.match(t, /Wallets: <b>2<\/b>, 1 with CORE\n🏦 CORE in all of them: 10 CORE/);
    // Withdrawals and failed trades are no volume; a fee counts once it was sent, without the referrer's part.
    assert.match(part("Last 24 hours", "Last 7 days"), /2 trades by 1 person\n📊 Traded: 150 CORE.*\n💰 Fees earned: <b>0\.800 CORE.*\n🎁 Paid to referrers: 0\.200 CORE.*\n⚠️ Not completed: 1/);
    assert.match(part("Last 7 days", "Since the start"), /3 trades.*\n📊 Traded: 450 CORE.*\n💰 Fees earned: <b>3\.8 CORE/);
    assert.match(part("Since the start", "Most traded"), /4 trades.*\n📊 Traded: 1,050 CORE.*\n💰 Fees earned: <b>9\.8 CORE/);
    assert.match(t, /1\. ROADSTER: 450 CORE, 3 trades/);
    assert.match(t, new RegExp(`<code>${FEE_WALLET}</code>\nBalance: 9 CORE`));
    assert.match(t, /USDT pairs: on ✅/);
    assert.ok(!t.includes(String(USER)) && !t.toLowerCase().includes((await x.wallet())!), "nobody's own wallet or id");
    assert.equal((await x.db.prepare("SELECT COUNT(*) AS n FROM trade_users").first<{n: number}>())!.n, 2, "asking makes no wallet");
  } finally {
    x.web.restore();
  }
});

test("/admin: nobody else gets it, by command or by button, not even the group's admins", async () => {
  const x = await room();
  try {
    await x.say("/admin");
    await x.say("/admin", 7);
    await x.tap("t:adm");
    assert.ok(x.texts().length && !x.texts().some((t) => /Fees earned|Admin/.test(t)));
    await x.db.prepare("DELETE FROM meta WHERE key = 'news:home'").run();
    await x.say("/admin", BOSS);
    assert.doesNotMatch(x.texts().at(-1)!, /Fees earned/);
  } finally {
    x.web.restore();
  }
});

test("/admin is only in the owner's menu, set once, and the pairs line never guesses", async () => {
  const x = await room("");
  try {
    await tradeCron(x.d);
    await tradeCron(x.d);
    const menus = x.calls.filter((c) => c.method === "setMyCommands").map((c) => c.body);
    const has = (m: any) => m.commands.some((c: any) => c.command === "admin");
    assert.deepEqual(menus.map((m) => [m.scope.type, m.scope.chat_id ?? 0, has(m)]), [["all_private_chats", 0, false], ["chat", BOSS, true]]);
    await x.say("/admin", BOSS);
    assert.match(x.texts().at(-1)!, /pairs: <b>off<\/b>/);
    x.d.client.getCode = async () => { throw new Error("offline"); };
    await x.say("/admin", BOSS);
    assert.doesNotMatch(x.texts().at(-1)!, /pairs/);
  } finally {
    x.web.restore();
  }
});
