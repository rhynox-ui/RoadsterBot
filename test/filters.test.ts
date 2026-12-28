import assert from "node:assert/strict";
import {test} from "node:test";
import {addWatch, handleUpdate, pickTargets, sampleAlert, type Deps} from "../src/bot";
import {chatWatches, getMeta, setMeta} from "../src/db";
import {buttons, caption, passes, type Watch} from "../src/format";
import {ensureWebhook, pollOnce} from "../src/scan";
import {webhookToken} from "../src/telegram";
import {parseLinks, parseValue} from "../src/settings";
import {env, fakeClient, fakeTelegram, curveLog, memoryD1, mockFetch} from "./helpers";

const GROUP = "-1001";
const ADMIN = 42;
const CURVE = "0x8692374f762a228f14c9d8fe83cbfc25262ac0b1";
const ROADSTER = "0x9bef3427e345dede701f75d3255e8e329df7e7fe";
const OTHER = "0x5555555555555555555555555555555555555555";
const WCORE = "0x40375c92d9faf44d2f9db9bd9ba41a3317a2404f";
const PAIR = "0x2d2198b540785e7df4aa80aeac6fe026bfeb8e9c";
const routes = {"/pools?page=1": {data: []}};

function setup(logs: any[] = []) {
  const db = memoryD1();
  const {tg, calls} = fakeTelegram({admins: [ADMIN]});
  const {client} = fakeClient({curves: [ROADSTER], 
    head: 1000,
    logs,
    coreUsd: 0.5,
    tokens: {
      [ROADSTER]: {name: "Roadster", symbol: "ROADSTER", decimals: 18, supply: 10n ** 27n},
      [OTHER]: {name: "Other", symbol: "OTH", decimals: 18, supply: 10n ** 24n},
      [WCORE]: {name: "Wrapped CORE", symbol: "WCORE", decimals: 18, supply: 10n ** 27n},
    },
    pools: {[PAIR]: [ROADSTER, WCORE]},
  });
  return {d: {env: env(db), db, tg, client} as Deps, db, calls};
}
const group = (text: string, extra: Record<string, unknown> = {}) => ({message: {message_id: 1, chat: {id: Number(GROUP), type: "supergroup", title: "Roadster"}, from: {id: ADMIN}, text, ...extra}});
const lastSay = (calls: any[]) => calls.filter((c) => c.method === "sendMessage" && c.body.chat_id === GROUP).at(-1)?.body.text as string;

test("setting values: amounts, off, toggles, emoji, source, buttons", () => {
  assert.deepEqual(parseValue("minbuy", "$1,500"), {value: 1500, shown: "$1,500.00"});
  assert.deepEqual(parseValue("minmcap", "10k"), {value: 10000, shown: "$10,000"});
  assert.deepEqual(parseValue("whale", "off"), {value: 0, shown: "off"});
  assert.equal(parseValue("step", "0"), null, "step must be at least $1");
  assert.equal(parseValue("minbuy", "abc"), null);
  assert.deepEqual(parseValue("sells", "ON"), {value: 1, shown: "on"});
  assert.equal(parseValue("sells", "maybe"), null);
  assert.deepEqual(parseValue("emoji", "🔥🔥"), {value: "🔥🔥", shown: "🔥🔥"});
  assert.equal(parseValue("emoji", "abc"), null);
  assert.equal(parseValue("emoji", "<b>"), null);
  assert.equal(parseValue("emoji", "🔥🔥🔥🔥"), null, "max 3 emoji");
  assert.equal(parseValue("source", "dex")?.value, "dex");
  assert.equal(parseValue("source", "cex"), null);
  assert.deepEqual(parseLinks("Website - https://roadsterx.site\nTelegram | https://t.me/x"), [
    {text: "Website", url: "https://roadsterx.site"},
    {text: "Telegram", url: "https://t.me/x"},
  ]);
  assert.equal(parseLinks("Bad - http://insecure.site"), null, "https only");
  assert.equal(parseLinks("a - https://a.b\nb - https://a.b\nc - https://a.b\nd - https://a.b"), null, "max 3");
  assert.equal(parseLinks("javascript:alert(1)"), null);
});

test("filters: market cap limits and MEV", () => {
  const w = {paused: 0, sells: 0, source: "all", min_usd: 0, ignore_mev: 1, min_mcap: 10_000, max_mcap: 100_000} as Watch;
  assert.equal(passes(w, {isBuy: true, usd: 50, source: "dex", mcap: 5_000}), false);
  assert.equal(passes(w, {isBuy: true, usd: 50, source: "dex", mcap: 50_000}), true);
  assert.equal(passes(w, {isBuy: true, usd: 50, source: "dex", mcap: 500_000}), false);
  assert.equal(passes(w, {isBuy: true, usd: 50, source: "dex", mcap: null}), false, "unknown mcap fails a limit");
  assert.equal(passes(w, {isBuy: true, usd: 50, source: "dex"}), true, "not checked yet = not filtered yet");
  assert.equal(passes(w, {isBuy: true, usd: 50, source: "dex", mcap: 50_000, mev: true}), false);
  assert.equal(passes({...w, ignore_mev: 0}, {isBuy: true, usd: 50, source: "dex", mcap: 50_000, mev: true}), true);
});

test("which token a group command is for", () => {
  const ws = [{token: ROADSTER, symbol: "ROADSTER"}, {token: OTHER, symbol: "OTH"}] as Watch[];
  assert.equal(pickTargets(ws, ["15"]).targets.length, 2, "no token named = all tokens");
  const one = pickTargets(ws, ["15", "$roadster"]);
  assert.deepEqual([one.targets.map((w) => w.symbol), one.words], [["ROADSTER"], ["15"]]);
  assert.equal(pickTargets(ws, ["on", OTHER]).targets[0].symbol, "OTH");
});

test("group commands: every filter, for one token or all", async () => {
  const m = mockFetch(routes);
  try {
    const {d, db, calls} = setup();
    await addWatch(d, GROUP, ROADSTER);
    await addWatch(d, GROUP, OTHER);
    const get = async (sym: string) => (await chatWatches(db, GROUP)).find((w) => w.symbol === sym)!;

    await handleUpdate(d, group("/minbuy 15"));
    assert.match(lastSay(calls), /Min buy for all 2 tokens here: \$15\.00/);
    assert.equal((await get("OTH")).min_usd, 15);

    await handleUpdate(d, group("/minbuy 50 $ROADSTER"));
    assert.equal((await get("ROADSTER")).min_usd, 50);
    assert.equal((await get("OTH")).min_usd, 15);

    for (const [cmd, col, val] of [
      ["/whale 2500", "whale_usd", 2500],
      ["/whale off", "whale_usd", 0],
      ["/step 25", "step_usd", 25],
      ["/minmcap 10k", "min_mcap", 10000],
      ["/maxmcap 1m", "max_mcap", 1000000],
      ["/emoji 🔥", "emoji", "🔥"],
      ["/sells on", "sells", 1],
      ["/price off", "show_price", 0],
      ["/mcap off", "show_mcap", 0],
      ["/holders off", "show_holders", 0],
      ["/mev off", "ignore_mev", 0],
      ["/source dex", "source", "dex"],
    ] as const) {
      await handleUpdate(d, group(`${cmd} $ROADSTER`));
      assert.equal((await get("ROADSTER"))[col], val, cmd);
    }

    await handleUpdate(d, group("/buttons Website - https://roadsterx.site\nX - https://x.com/Roadcoredao $ROADSTER"));
    assert.deepEqual(JSON.parse((await get("ROADSTER")).links), [
      {text: "Website", url: "https://roadsterx.site"},
      {text: "X", url: "https://x.com/Roadcoredao"},
    ]);
    await handleUpdate(d, group("/buttons off"));
    assert.equal((await get("ROADSTER")).links, "[]");

    await handleUpdate(d, group("/media", {reply_to_message: {animation: {file_id: "GIF9"}}}));
    assert.match(lastSay(calls), /Media set for all 2 tokens here/);
    assert.equal((await get("OTH")).media_id, "GIF9");
    await handleUpdate(d, group("/media off $OTH"));
    assert.equal((await get("OTH")).media_id, null);

    await handleUpdate(d, group("/pause $OTH"));
    assert.equal((await get("OTH")).paused, 1);
    await handleUpdate(d, group("/resume"));
    assert.equal((await get("OTH")).paused, 0);

    await handleUpdate(d, group("/minbuy lots"));
    assert.match(lastSay(calls), /Min buy: Send \/minbuy with the minimum buy/);

    await handleUpdate(d, group("/settings $ROADSTER"));
    assert.match(lastSay(calls), /Min buy: \$50\.00[\s\S]*Which buys: DEX only[\s\S]*Ignore MEV bots: off/);

    const before = calls.length;
    await handleUpdate(d, group("/test $ROADSTER"));
    const test = calls.slice(before).find((c) => /Test alert/.test(c.body.text ?? c.body.caption ?? ""));
    assert.ok(test, "test alert sent to the chat");
  } finally {
    m.restore();
  }
});

test("non-admins can't change filters", async () => {
  const m = mockFetch(routes);
  try {
    const {d, db, calls} = setup();
    await addWatch(d, GROUP, ROADSTER);
    await handleUpdate(d, {message: {message_id: 1, chat: {id: Number(GROUP), type: "supergroup"}, from: {id: 7}, text: "/minbuy 999"}});
    assert.match(lastSay(calls), /Only admins/);
    assert.equal((await chatWatches(db, GROUP))[0].min_usd, 0);
  } finally {
    m.restore();
  }
});

test("alert: custom buttons, hidden mcap/holders, whale header off", () => {
  const w = {chat_id: GROUP, token: ROADSTER, symbol: "ROADSTER", min_usd: 0, whale_usd: 0, emoji: "🟢", step_usd: 10, show_price: 1, show_mcap: 0, show_holders: 0, links: JSON.stringify([{text: "Site", url: "https://roadsterx.site"}])} as Watch;
  const a = sampleAlert(w, "https://roadsterx.site");
  const c = caption(a, w);
  assert.doesNotMatch(c, /WHALE|MCap|Holders/);
  assert.deepEqual(buttons(a, w).inline_keyboard[1], [{text: "Site", url: "https://roadsterx.site"}]);
});

test("MEV: a wallet that buys and sells in the same block is skipped; others still post", async () => {
  const m = mockFetch(routes);
  try {
    const BOT = "0x9999999999999999999999999999999999999999";
    const USER = "0x3333333333333333333333333333333333333333";
    const trade = (who: string, isBuy: boolean, block: number) =>
      curveLog({token: ROADSTER, who, isBuy, core: 100n, block, curve: CURVE});
    const {d, db, calls} = setup([trade(BOT, true, 995), trade(USER, true, 995), trade(BOT, false, 995)]);
    await addWatch(d, GROUP, ROADSTER);
    await setMeta(db, "cursor", "990");
    await pollOnce(d, new Map());
    const alerts = calls.filter((c) => c.method === "sendMessage" && /Buy!|Sell!/.test(c.body.text));
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].body.text, /0x3333/);
  } finally {
    m.restore();
  }
});

test("market-cap filter in the scanner", async () => {
  const m = mockFetch(routes);
  try {
    const buy = curveLog({token: ROADSTER, who: OTHER, core: 100n, block: 995, curve: CURVE});
    const {d, db, calls} = setup([buy]);
    await addWatch(d, GROUP, ROADSTER);
    await db.prepare("UPDATE watches SET min_mcap = 10000").run(); // mcap here is $5,000
    await setMeta(db, "cursor", "990");
    await pollOnce(d, new Map());
    assert.equal(calls.filter((c) => /Buy!/.test(c.body.text ?? "")).length, 0);
  } finally {
    m.restore();
  }
});

test("webhook: connects itself, and sends the command list again when it changes", async () => {
  const {d, db, calls} = setup();
  assert.equal(await ensureWebhook(d.env, db, d.tg, "https://roadsterbot.example.workers.dev/"), true);
  const hook = calls.find((c) => c.method === "setWebhook")!;
  assert.equal(hook.body.url, "https://roadsterbot.example.workers.dev/telegram");
  assert.equal(hook.body.secret_token, await webhookToken("secret"));
  assert.match(hook.body.secret_token, /^[0-9a-f]{64}$/, "only characters Telegram allows");
  const cmds = calls.find((c) => c.method === "setMyCommands")!.body.commands.map((c: any) => c.command);
  assert.deepEqual(cmds, ["add", "remove", "list", "minbuy", "media", "emoji", "sells", "raid", "endraid", "leaderboard", "stickers", "filter", "filters", "protect", "protection", "portal", "rules", "warn", "mute", "ban", "pause", "resume", "test", "settings", "help"]);
  const n = calls.length;
  await ensureWebhook(d.env, db, d.tg, "https://roadsterbot.example.workers.dev");
  assert.equal(calls.length, n, "no calls when nothing changed");
  await setMeta(db, "webhook", "https://roadsterbot.example.workers.dev/telegram"); // old format
  await ensureWebhook(d.env, db, d.tg, "https://roadsterbot.example.workers.dev");
  assert.ok(calls.length > n);
  assert.match((await getMeta(db, "webhook"))!.value, /\|add,remove/);
});

test("webhook failure is saved for checking, and cleared once it works", async () => {
  const db = memoryD1();
  let fail = true;
  const {tg} = fakeTelegram({fail: (m) => (m === "setWebhook" && fail ? {ok: false, error_code: 400, description: "Bad Request: secret token contains unallowed characters"} : null)});
  const e = env(db);
  assert.equal(await ensureWebhook(e, db, tg, "https://x.workers.dev"), false);
  assert.match((await getMeta(db, "webhook_error"))!.value, /unallowed characters/);
  fail = false;
  assert.equal(await ensureWebhook(e, db, tg, "https://x.workers.dev"), true);
  assert.equal(await getMeta(db, "webhook_error"), null);
});
