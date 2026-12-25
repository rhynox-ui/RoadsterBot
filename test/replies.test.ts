import assert from "node:assert/strict";
import {test} from "node:test";
import {addWatch, GROUP_COMMANDS, handleUpdate, RESERVED, type Deps} from "../src/bot";
import {getMeta} from "../src/db";
import {parseFilter, slug, syncAllMenus} from "../src/replies";
import {env, fakeClient, fakeTelegram, memoryD1, mockFetch} from "./helpers";

const GROUP = "-1001";
const ADMIN = 42;
const USER = 7;
const CA = "0x9bef3427e345dede701f75d3255e8e329df7e7fe";

async function setup() {
  const db = memoryD1();
  const {tg, calls} = fakeTelegram({admins: [ADMIN]});
  const {client} = fakeClient({curves: [CA], tokens: {[CA]: {name: "Roadster", symbol: "ROADSTER", decimals: 18, supply: 10n ** 27n}}});
  const d: Deps = {env: env(db), db, tg, client, now: 1_000_000};
  const m = mockFetch({});
  await addWatch(d, GROUP, CA);
  m.restore();
  const say = async (from: number, text: string, extra: Record<string, unknown> = {}) => {
    d.now! += 10_000;
    const n = calls.length;
    await handleUpdate(d, {message: {message_id: 9, chat: {id: Number(GROUP), type: "supergroup", title: "Roadster"}, from: {id: from}, text, ...extra}});
    return calls.slice(n).filter((c) => c.method === "sendMessage").map((c) => c.body.text as string);
  };
  return {d, db, calls, say};
}

test("names and texts", () => {
  assert.equal(slug("Website"), "website");
  assert.equal(slug("Join us 🚀"), "join_us");
  assert.equal(slug("𝕏"), "");
  assert.deepEqual(parseFilter("/Website - https://a.b"), {name: "website", text: "https://a.b"});
  assert.deepEqual(parseFilter("rules Be nice\nNo spam"), {name: "rules", text: "Be nice\nNo spam"});
  assert.equal(parseFilter("we<b>  x"), null);
});

test("the alert buttons and the token answer by themselves, as a command or as the word", async () => {
  const {say} = await setup();
  await say(ADMIN, "/buttons Website - https://roadsterx.site\nPlay - https://roadsterx.site/race/\nX - https://x.com/Roadcoredao");
  assert.match((await say(USER, "/website"))[0], /https:\/\/roadsterx\.site$/);
  assert.match((await say(USER, "Website"))[0], /https:\/\/roadsterx\.site$/);
  assert.match((await say(USER, "/X"))[0], /x\.com\/Roadcoredao/);
  assert.match((await say(USER, "/play@RoadsterBuyBot"))[0], /race/);
  assert.match((await say(USER, "/ca"))[0], new RegExp(`<code>${CA}</code>`));
  assert.match((await say(USER, "CA"))[0], new RegExp(CA));
  assert.match((await say(USER, "/buy"))[0], new RegExp(`memeko\\.fun/token/${CA}/`));
  assert.match((await say(USER, "/chart"))[0], /memeko\.fun/);
  // Normal talk and unknown commands stay quiet.
  for (const t of ["my website is down", "hello", "/ban", "/website@OtherBot", "x.com"]) assert.deepEqual(await say(USER, t), [], t);
});

test("admins add, change and remove replies; members can't", async () => {
  const {say} = await setup();
  assert.match((await say(USER, "/filter website https://bad.site"))[0], /Only admins/);
  assert.deepEqual(await say(USER, "/website"), []);
  await say(ADMIN, "/filter telegram https://t.me/one");
  await say(ADMIN, "/filter telegram https://t.me/two <b>&");
  assert.deepEqual(await say(USER, "telegram"), ["https://t.me/two &lt;b&gt;&amp;"]);
  await say(ADMIN, "/filter rules", {reply_to_message: {message_id: 3, text: "Be kind.\nNo spam."}});
  assert.deepEqual(await say(USER, "/rules"), ["Be kind.\nNo spam."]);
  const list = (await say(USER, "/filters"))[0];
  for (const x of ["/telegram", "/rules: Be kind. No spam.", "/ca"]) assert.ok(list.includes(x), x);
  assert.match((await say(ADMIN, "/filter add hi"))[0], /already one of my commands/);
  assert.match((await say(ADMIN, "/filter website"))[0], /Send the name, then the reply/);
  assert.match((await say(ADMIN, "/stopfilter telegram"))[0], /Removed/);
  assert.deepEqual(await say(USER, "/telegram"), []);
});

test("replies can't be used to flood the group", async () => {
  const {d, say, calls} = await setup();
  let n = 0;
  for (let i = 0; i < 6; i++) n += (await say(USER, "/ca")).length;
  assert.equal(n, 6, "every 10 seconds is fine");
  const before = calls.filter((c) => c.method === "sendMessage").length;
  const now = d.now!;
  for (let i = 0; i < 30; i++) {
    d.now = now + 60_000 + i;
    await handleUpdate(d, {message: {message_id: 9, chat: {id: Number(GROUP), type: "supergroup"}, from: {id: USER}, text: ["/ca", "/buy", "/chart"][i % 3]}});
  }
  assert.equal(calls.filter((c) => c.method === "sendMessage").length - before, 3, "each one once");
});

test("the group's own / menu lists its replies first, and is only sent when it changed", async () => {
  const {d, db, say, calls} = await setup();
  await db.prepare("INSERT INTO chats (chat_id, title, type, updated_at) VALUES (?, 'R', 'supergroup', 1) ON CONFLICT DO NOTHING").bind(GROUP).run();
  await say(ADMIN, "/buttons Website - https://roadsterx.site");
  const last = calls.filter((c) => c.method === "setMyCommands").at(-1)!;
  assert.deepEqual(last.body.scope, {type: "chat", chat_id: GROUP});
  assert.deepEqual(last.body.commands.slice(0, 5).map((c: any) => c.command), ["website", "ca", "buy", "chart", "add"]);
  assert.ok(last.body.commands.every((c: any) => /^[a-z0-9_]{1,32}$/.test(c.command) && c.description.length > 0));
  const n = calls.length;
  await syncAllMenus({db, tg: d.tg, site: "https://www.memeko.fun"}, GROUP_COMMANDS, RESERVED);
  assert.equal(calls.length, n, "nothing changed");
  assert.ok(await getMeta(db, `menu:${GROUP}`));
});

test("two filters in one message, with capitals, are saved as two; addresses are tap-to-copy", async () => {
  const {say} = await setup();
  const r = await say(ADMIN, `/filter ca ${CA}\n\n/Filter X https://x.com/Roadcoredao`);
  assert.equal(r.length, 1);
  assert.match(r[0], /Saved: \/ca, \/x/);
  assert.deepEqual(await say(USER, "/ca"), [`<code>${CA}</code>`]);
  assert.deepEqual(await say(USER, "CA"), [`<code>${CA}</code>`]);
  assert.deepEqual(await say(USER, "/X"), ["https://x.com/Roadcoredao"]);
  // One bad line doesn't stop the good one, and a link holding an address stays a link.
  const mixed = (await say(ADMIN, `/filter add hi\n/filter@RoadsterBuyBot page https://www.memeko.fun/token/${CA}/`))[0];
  assert.match(mixed, /Saved: \/page/);
  assert.match(mixed, /already one of my commands/);
  assert.deepEqual(await say(USER, "/page"), [`https://www.memeko.fun/token/${CA}/`]);
  // Normal text over several lines is still one reply.
  await say(ADMIN, "/filter rules Be kind\nUse /filters to see more");
  assert.deepEqual(await say(USER, "/rules"), ["Be kind\nUse /filters to see more"]);
});
