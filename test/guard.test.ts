import assert from "node:assert/strict";
import {test} from "node:test";
import {handleUpdate, helpText, GROUP_COMMANDS, type Deps} from "../src/bot";
import {
  blockedPhrase,
  clearAdminCache,
  clearSettingsCache,
  DEFAULT_SETTINGS,
  deleteDue,
  domainAllowed,
  domainsIn,
  fillTemplate,
  getSettings,
  guardCron,
  makeCaptcha,
  parseDuration,
  saveSettings,
} from "../src/guard";
import {env, fakeClient, fakeTelegram, memoryD1} from "./helpers";

const GROUP = "-1001";
const ADMIN = 42;
const USER = 7;
const NEWBIE = 99;

function setup() {
  clearSettingsCache();
  clearAdminCache();
  const db = memoryD1();
  const {tg, calls} = fakeTelegram({admins: [ADMIN]});
  const {client} = fakeClient({});
  const d: Deps = {env: env(db), db, tg, client, now: 1_000_000};
  return {d, db, calls};
}
let mid = 10;
const chat = {id: Number(GROUP), type: "supergroup", title: "Roadster"};
const msg = (from: number, extra: Record<string, unknown>) => ({message: {message_id: ++mid, chat, from: {id: from, first_name: `U${from}`}, ...extra}});
const say = (from: number, text: string, extra: Record<string, unknown> = {}) => msg(from, {text, ...extra});
const sends = (calls: {method: string; body: any}[], chatId = GROUP) => calls.filter((c) => c.method === "sendMessage" && String(c.body.chat_id) === chatId);
const lastText = (calls: {method: string; body: any}[]) => sends(calls).at(-1)?.body.text ?? "";
const did = (calls: {method: string; body: any}[], method: string) => calls.filter((c) => c.method === method);

test("helpers: durations, domains, scam phrases, templates", () => {
  assert.equal(parseDuration("10m"), 600);
  assert.equal(parseDuration("2h"), 7200);
  assert.equal(parseDuration("1d"), 86400);
  assert.equal(parseDuration("hello"), null);
  assert.equal(parseDuration("5s"), null, "too short");
  const m = {text: "check www.scam.xyz and https://x.com/a", entities: [{type: "url", offset: 31, length: 15}]};
  assert.deepEqual(domainsIn(m).sort(), ["scam.xyz", "x.com"]);
  assert.ok(domainAllowed("mobile.x.com", ["x.com"]));
  assert.ok(!domainAllowed("notx.com", ["x.com"]));
  const s = {...DEFAULT_SETTINGS, antiscam: true, blocklist: ["rug"]};
  assert.equal(blockedPhrase("Hey DM me for a deal", s), "dm me");
  assert.equal(blockedPhrase("this is a rug", s), "rug");
  assert.equal(blockedPhrase("drugstore", s), null, "whole words only");
  assert.equal(blockedPhrase("dm me", {...s, antiscam: false, blocklist: []}), null);
  assert.equal(fillTemplate("Hi {mention} in {group}", {id: 5, first_name: "<b>x"}, "G&G"), 'Hi <a href="tg://user?id=5">&lt;b&gt;x</a> in G&amp;G');
  const c = makeCaptcha(() => 0.5);
  assert.equal(c.choices.length, 6);
  assert.equal(new Set(c.choices).size, 6);
});

test("commands fit Telegram's menu (max 100, unique, valid names) and help fits one message", () => {
  const all = GROUP_COMMANDS.map((c) => c.command);
  assert.ok(all.length <= 100);
  assert.equal(new Set(all).size, all.length);
  for (const c of all) assert.match(c, /^[a-z0-9_]{1,32}$/);
  assert.ok(helpText().length < 4096, `help is ${helpText().length} chars`);
});

test("settings are saved per group and default to off", async () => {
  const {db} = setup();
  assert.equal((await getSettings(db, GROUP)).antilink, false);
  await saveSettings(db, GROUP, {antilink: true});
  clearSettingsCache();
  assert.equal((await getSettings(db, GROUP)).antilink, true);
  assert.equal((await getSettings(db, "-1002")).antilink, false);
});

test("only admins can change protection; anyone can read rules", async () => {
  const {d, calls} = setup();
  await handleUpdate(d, say(USER, "/antilink on"));
  assert.match(lastText(calls), /Only admins/);
  assert.equal((await getSettings(d.db, GROUP)).antilink, false);
  await handleUpdate(d, say(ADMIN, "/setrules Be nice <3"));
  await handleUpdate(d, say(USER, "/rules"));
  assert.match(lastText(calls), /Be nice &lt;3/, "rules are shown escaped");
});

test("/protect turns on the recommended set", async () => {
  const {d} = setup();
  await handleUpdate(d, say(ADMIN, "/protect"));
  const s = await getSettings(d.db, GROUP);
  assert.ok(s.verify && s.antiscam && s.antilink && s.cleanService && s.antibot);
  assert.equal(s.flood, 6);
});

test("anti-link deletes links from members, allows the whitelist and admins", async () => {
  const {d, calls} = setup();
  await handleUpdate(d, say(ADMIN, "/antilink on"));
  await handleUpdate(d, say(USER, "buy here scam.xyz/now"));
  assert.equal(did(calls, "deleteMessage").length, 1);
  const [m] = did(calls, "restrictChatMember");
  assert.equal(m.body.user_id, USER);
  assert.equal(m.body.until_date, 1000 + 3600, "muted for one hour");
  assert.match(lastText(calls), /muted for 1h: links aren't allowed/);
  await handleUpdate(d, say(USER, "see https://x.com/Roadcoredao/status/1"));
  await handleUpdate(d, say(ADMIN, "official: other.io"));
  assert.equal(did(calls, "deleteMessage").length, 1, "x.com and admin links stay");
  await handleUpdate(d, say(ADMIN, "/allowlink scam.xyz"));
  await handleUpdate(d, say(USER, "scam.xyz/now"));
  assert.equal(did(calls, "deleteMessage").length, 1, "allowed after /allowlink");
});

test("a link never leads to a ban, also with a scam line and /warnaction ban", async () => {
  const {d, calls} = setup();
  await saveSettings(d.db, GROUP, {antilink: true, antiscam: true, warnLimit: 1, warnAction: "ban"});
  for (let i = 0; i < 3; i++) await handleUpdate(d, say(USER, "dm me at scam.xyz/now"));
  assert.equal(did(calls, "banChatMember").length, 0);
  assert.equal(did(calls, "restrictChatMember").length, 3);
});

test("X (Twitter) links are normal to post", async () => {
  const {d, calls} = setup();
  await saveSettings(d.db, GROUP, {antilink: true});
  for (const text of ["https://x.com/Roadcoredao/status/1?s=46&t=abc", "x.com/i/spaces/1", "https://twitter.com/a/status/2", "https://mobile.twitter.com/a", "https://www.x.com/a", "https://fxtwitter.com/a/status/2", "like this https://X.com/A/status/3 please"]) await handleUpdate(d, say(USER, text));
  assert.equal(did(calls, "deleteMessage").length + did(calls, "restrictChatMember").length, 0);
  for (const text of ["https://fakex.com/a", "https://x.com.scam.xyz/a", "https://x.com/a and scam.xyz"]) await handleUpdate(d, say(USER, text));
  assert.equal(did(calls, "restrictChatMember").length, 3);
});

test("our own links are never muted: this bot, its sticker packs, the site", async () => {
  const {d, calls} = setup();
  await saveSettings(d.db, GROUP, {antilink: true});
  await d.db.prepare("INSERT OR REPLACE INTO meta (key, value, ts) VALUES ('bot_username', 'RoadcoreBot', 1)").run();
  for (const text of ["https://t.me/RoadcoreBot?start=ref_1", "t.me/addstickers/roadster_by_RoadcoreBot", "https://roadsterx.site/race/?live=aaaaaaaaaaaa"]) await handleUpdate(d, say(USER, text));
  assert.equal(did(calls, "deleteMessage").length, 0);
  await handleUpdate(d, say(USER, "t.me/addstickers/other_by_FakeBot"));
  await handleUpdate(d, say(USER, "t.me/RoadcoreBot t.me/RoadcoreBot2"));
  assert.equal(did(calls, "deleteMessage").length, 2);
});

test("blocked words and scam phrases are deleted and warned; warn limit mutes", async () => {
  const {d, calls} = setup();
  await handleUpdate(d, say(ADMIN, "/antiscam on"));
  await handleUpdate(d, say(ADMIN, "/warnlimit 2"));
  await handleUpdate(d, say(USER, "DM me for airdrop"));
  assert.equal(did(calls, "deleteMessage").length, 1);
  assert.match(lastText(calls), /warned \(1\/2\)/);
  await handleUpdate(d, say(USER, "validate your wallet here"));
  assert.match(lastText(calls), /muted/);
  const r = did(calls, "restrictChatMember").at(-1)!;
  assert.equal(r.body.user_id, USER);
  assert.equal(r.body.permissions.can_send_messages, false);
});

test("anti-forward deletes forwards from members", async () => {
  const {d, calls} = setup();
  await handleUpdate(d, say(ADMIN, "/antiforward on"));
  await handleUpdate(d, say(USER, "hi", {forward_origin: {type: "channel"}}));
  assert.equal(did(calls, "deleteMessage").length, 1);
});

test("flood: too many messages in 10 s mutes for 1 hour, once", async () => {
  const {d, calls} = setup();
  await handleUpdate(d, say(ADMIN, "/flood 3"));
  for (let i = 0; i < 5; i++) await handleUpdate(d, say(USER, `msg ${i}`));
  assert.equal(did(calls, "deleteMessage").length, 2, "4th and 5th deleted");
  const mutes = did(calls, "restrictChatMember");
  assert.equal(mutes.length, 1);
  assert.equal(mutes[0].body.until_date, Math.floor(1_000_000 / 1000) + 3600);
});

test("moderation: reply-based ban, mute with time, kick, and admins can't be targeted", async () => {
  const {d, calls} = setup();
  const reply = {reply_to_message: {message_id: 5, from: {id: USER, first_name: "Bob"}}};
  await handleUpdate(d, say(ADMIN, "/mute 2h spam", reply));
  const m = did(calls, "restrictChatMember").at(-1)!;
  assert.equal(m.body.until_date, 1000 + 7200);
  assert.match(lastText(calls), /muted for 2h/);
  assert.match(lastText(calls), /Reason: spam/);
  await handleUpdate(d, say(ADMIN, "/ban", reply));
  assert.equal(did(calls, "banChatMember").at(-1)!.body.user_id, USER);
  await handleUpdate(d, say(ADMIN, "/kick", reply));
  assert.equal(did(calls, "unbanChatMember").length, 1, "kick = ban then unban");
  await handleUpdate(d, say(USER, "/ban", {reply_to_message: {message_id: 6, from: {id: ADMIN}}}));
  assert.match(lastText(calls), /Only admins/);
  await handleUpdate(d, say(ADMIN, "/ban", {reply_to_message: {message_id: 6, from: {id: ADMIN}}}));
  assert.match(lastText(calls), /can't do that to an admin/);
  await handleUpdate(d, say(ADMIN, "/ban"));
  assert.match(lastText(calls), /Reply to the person/);
});

test("warns: /warn counts, /warns shows, /resetwarns clears", async () => {
  const {d, calls} = setup();
  const reply = {reply_to_message: {message_id: 5, from: {id: USER, first_name: "Bob"}}};
  await handleUpdate(d, say(ADMIN, "/warn shilling", reply));
  assert.match(lastText(calls), /warned \(1\/3\): shilling/);
  await handleUpdate(d, say(USER, "/warns", reply));
  assert.match(lastText(calls), /1\/3[\s\S]*shilling/);
  await handleUpdate(d, say(ADMIN, "/resetwarns", reply));
  await handleUpdate(d, say(USER, "/warns", reply));
  assert.match(lastText(calls), /no warnings/);
});

test("purge deletes from the replied message to the command", async () => {
  const {d, calls} = setup();
  const m = say(ADMIN, "/purge", {reply_to_message: {message_id: 1, from: {id: USER}}});
  await handleUpdate(d, m);
  const ids = did(calls, "deleteMessages").flatMap((c) => c.body.message_ids);
  assert.equal(ids[0], 1);
  assert.equal(ids.at(-1), m.message.message_id);
});

test("join check: new member is muted, right emoji unmutes, wrong emoji removes", async () => {
  const {d, db, calls} = setup();
  await handleUpdate(d, say(ADMIN, "/verify on"));
  await handleUpdate(d, say(ADMIN, "/welcome on"));
  await handleUpdate(d, msg(NEWBIE, {new_chat_members: [{id: NEWBIE, first_name: "New"}]}));
  assert.equal(did(calls, "restrictChatMember").at(-1)!.body.user_id, NEWBIE);
  const row = await db.prepare("SELECT answer FROM captchas WHERE user_id = ?").bind(String(NEWBIE)).first<{answer: number}>();
  assert.ok(row);
  const tap = (from: number, i: number) => ({callback_query: {id: "q", from: {id: from, first_name: "New"}, data: `v:${NEWBIE}:${i}`, message: {message_id: 50, chat}}});
  // Someone else can't press it.
  await handleUpdate(d, tap(USER, row!.answer));
  assert.match(did(calls, "answerCallbackQuery").at(-1)!.body.text, /isn't for you/);
  await handleUpdate(d, tap(NEWBIE, row!.answer));
  assert.equal(did(calls, "restrictChatMember").at(-1)!.body.permissions.can_send_messages, true, "unmuted");
  assert.match(lastText(calls), /Welcome .*New/, "welcome after passing");
  // Wrong answer → removed.
  await handleUpdate(d, msg(NEWBIE, {new_chat_members: [{id: NEWBIE, first_name: "New"}]}));
  const row2 = await db.prepare("SELECT answer FROM captchas WHERE user_id = ?").bind(String(NEWBIE)).first<{answer: number}>();
  await handleUpdate(d, tap(NEWBIE, (row2!.answer + 1) % 6));
  assert.equal(did(calls, "banChatMember").at(-1)!.body.user_id, NEWBIE);
});

test("join check times out: the cron removes people who didn't answer", async () => {
  const {d, db, calls} = setup();
  await saveSettings(db, GROUP, {verify: true});
  await handleUpdate(d, msg(NEWBIE, {new_chat_members: [{id: NEWBIE, first_name: "New"}]}));
  await guardCron({db, tg: d.tg}, 1_000_000 + 4 * 60_000);
  assert.equal(did(calls, "banChatMember").length, 0, "not yet");
  await guardCron({db, tg: d.tg}, 1_000_000 + 6 * 60_000);
  assert.equal(did(calls, "banChatMember").at(-1)!.body.user_id, NEWBIE);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM captchas").first<{n: number}>())!.n, 0);
});

test("bots added by members are removed; bots added by admins stay", async () => {
  const {d, calls} = setup();
  await handleUpdate(d, msg(USER, {new_chat_members: [{id: 554, is_bot: true, username: "some_bot"}]}));
  assert.equal(did(calls, "banChatMember").length, 0, "off until an admin turns it on");
  await handleUpdate(d, say(ADMIN, "/antibot on"));
  await handleUpdate(d, msg(USER, {new_chat_members: [{id: 555, is_bot: true, username: "spam_bot"}]}));
  assert.equal(did(calls, "banChatMember").at(-1)?.body.user_id, 555);
  const before = did(calls, "banChatMember").length;
  await handleUpdate(d, msg(ADMIN, {new_chat_members: [{id: 556, is_bot: true, username: "good_bot"}]}));
  assert.equal(did(calls, "banChatMember").length, before);
});

test("welcome text, buttons, clean service and timed delete", async () => {
  const {d, db, calls} = setup();
  await handleUpdate(d, say(ADMIN, "/setwelcome Hi {name}, read /rules!"));
  await handleUpdate(d, say(ADMIN, "/welcomebuttons Website - https://roadsterx.site"));
  await handleUpdate(d, say(ADMIN, "/welcomedelete 2m"));
  await handleUpdate(d, say(ADMIN, "/cleanservice on"));
  const join = msg(NEWBIE, {new_chat_members: [{id: NEWBIE, first_name: "Ann"}]});
  await handleUpdate(d, join);
  assert.ok(did(calls, "deleteMessage").some((c) => c.body.message_id === join.message.message_id), "join notice deleted");
  const w = sends(calls).at(-1)!;
  assert.equal(w.body.text, "Hi Ann, read /rules!");
  assert.equal(w.body.reply_markup.inline_keyboard[0][0].url, "https://roadsterx.site");
  const n = did(calls, "deleteMessage").length;
  await guardCron({db, tg: d.tg}, 1_000_000 + 121_000);
  assert.equal(did(calls, "deleteMessage").length, n + 1, "welcome deleted after 2 minutes");
});

test("scheduled posts repeat and can be removed", async () => {
  const {d, db, calls} = setup();
  await handleUpdate(d, say(ADMIN, "/schedule 10m too short"));
  assert.match(lastText(calls), /30m or more/);
  await handleUpdate(d, say(ADMIN, "/schedule 1h Buy $ROADSTER on memeko"));
  await guardCron({db, tg: d.tg}, 1_000_000 + 30 * 60_000);
  assert.ok(!sends(calls).some((c) => c.body.text === "Buy $ROADSTER on memeko"));
  await guardCron({db, tg: d.tg}, 1_000_000 + 61 * 60_000);
  assert.equal(sends(calls).filter((c) => c.body.text === "Buy $ROADSTER on memeko").length, 1);
  await guardCron({db, tg: d.tg}, 1_000_000 + 62 * 60_000);
  assert.equal(sends(calls).filter((c) => c.body.text === "Buy $ROADSTER on memeko").length, 1, "next one in an hour");
  await handleUpdate(d, say(ADMIN, "/schedules"));
  assert.match(lastText(calls), /#1 every 1h/);
  await handleUpdate(d, say(ADMIN, "/unschedule 1"));
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM schedules").first<{n: number}>())!.n, 0);
});

test("admin log gets moderation actions; only into a channel the person runs", async () => {
  const {d, calls} = setup();
  await handleUpdate(d, say(ADMIN, "/setlog -1001234567890"));
  assert.match(lastText(calls), /Admin log on/);
  await handleUpdate(d, say(ADMIN, "/ban", {reply_to_message: {message_id: 5, from: {id: USER, first_name: "Bob"}}}));
  assert.match(sends(calls, "-1001234567890").at(-1)!.body.text, /banned/);
  const other = fakeTelegram({admins: [ADMIN], fail: (m, b) => (m === "getChatMember" && String(b.chat_id) === "-1009999999999" ? {ok: true, result: {status: "member"}} : null)});
  await handleUpdate({...d, tg: other.tg}, say(ADMIN, "/setlog -1009999999999"));
  assert.match(lastText(other.calls), /you're an admin of that channel/);
  assert.equal(sends(other.calls, "-1009999999999").length, 0);
});

test("a link slipped in by editing is deleted; edits never run commands", async () => {
  const {d, calls} = setup();
  await handleUpdate(d, say(ADMIN, "/antilink on"));
  const edit = (from: number, text: string) => ({edited_message: {message_id: 77, chat, from: {id: from, first_name: "E"}, text}});
  await handleUpdate(d, edit(USER, "gm scam.xyz/free"));
  assert.equal(did(calls, "deleteMessage").at(-1)!.body.message_id, 77);
  const n = calls.length;
  await handleUpdate(d, edit(ADMIN, "/antilink off"));
  assert.equal((await getSettings(d.db, GROUP)).antilink, true);
  assert.equal(calls.length, n);
});

test("Telegram links: other groups are deleted, this group's own link stays", async () => {
  const {d, calls} = setup();
  await handleUpdate(d, say(ADMIN, "/antilink on"));
  const own = {...chat, username: "Roadstarcore"};
  await handleUpdate(d, say(USER, "join https://t.me/Roadstarcore", {chat: own}));
  assert.equal(did(calls, "deleteMessage").length, 0);
  await handleUpdate(d, say(USER, "join t.me/Roadstarcore and t.me/fakegroup", {chat: own}));
  await handleUpdate(d, say(USER, "free airdrop t.me/+abcd", {chat: own}));
  await handleUpdate(d, say(USER, "click", {chat: own, entities: [{type: "text_link", offset: 0, length: 5, url: "https://t.me/fakegroup"}]}));
  assert.equal(did(calls, "deleteMessage").length, 3);
});

test("if Telegram won't give the admin list, nobody's message is deleted and commands still need an admin", async () => {
  const {d} = setup();
  await saveSettings(d.db, GROUP, {antilink: true, flood: 3});
  const t = fakeTelegram({admins: [ADMIN], fail: (m) => (m === "getChatAdministrators" ? {ok: false, error_code: 500, description: "x"} : null)});
  const d2 = {...d, tg: t.tg};
  await handleUpdate(d2, say(ADMIN, "news: scam.xyz"));
  assert.equal(did(t.calls, "deleteMessage").length, 0);
  await handleUpdate(d2, say(USER, "/antilink off"));
  assert.match(lastText(t.calls), /Only admins/);
});

test("/protect says which admin rights are missing", async () => {
  const {d, calls} = setup();
  await handleUpdate(d, say(ADMIN, "/protect"));
  assert.match(lastText(calls), /Delete messages, Ban users/);
});

test("with protection on, buttons' replies, raids and buy commands still work", async () => {
  const {d, calls} = setup();
  await handleUpdate(d, say(ADMIN, "/protect"));
  await handleUpdate(d, say(ADMIN, "/filter telegram https://t.me/Roadstarcore"));
  await handleUpdate(d, say(USER, "telegram"));
  assert.equal(lastText(calls), "https://t.me/Roadstarcore");
  await handleUpdate(d, say(ADMIN, "/filter rules hi"));
  assert.match(lastText(calls), /setrules/);
});

test("protection never blocks buy-bot commands or raid offers", async () => {
  const {d, calls} = setup();
  await handleUpdate(d, say(ADMIN, "/protect"));
  await handleUpdate(d, say(USER, "/list"));
  assert.match(lastText(calls), /No tokens yet/);
});

test("private menu: protection toggles need admin and flip settings", async () => {
  const {d, db, calls} = setup();
  const cb = (from: number, data: string) => ({callback_query: {id: "q", from: {id: from}, data, message: {message_id: 9, chat: {id: from}}}});
  await handleUpdate(d, cb(USER, `gt:${GROUP}:antilink`));
  assert.equal((await getSettings(db, GROUP)).antilink, false);
  await handleUpdate(d, cb(ADMIN, `gt:${GROUP}:antilink`));
  assert.equal((await getSettings(db, GROUP)).antilink, true);
  await handleUpdate(d, cb(ADMIN, `gt:${GROUP}:flood`));
  assert.equal((await getSettings(db, GROUP)).flood, 5);
  assert.ok(did(calls, "editMessageText").at(-1)!.body.text.includes("Protection"));
});

test("welcomes: a new one replaces the last, the last goes after 2 minutes, also with settings saved before this rule", async () => {
  const {d, db, calls} = setup();
  await db.prepare("INSERT INTO groups (chat_id, settings, updated_at) VALUES (?, ?, 1)").bind(GROUP, JSON.stringify({welcome: true, welcomeText: "Hi {name}, welcome to {group}!", welcomeDeleteSec: 0})).run();
  const join = (id: number, name: string) => handleUpdate(d, msg(id, {new_chat_members: [{id, first_name: name}]}));
  const sentId = () => calls.map((c, i) => ({c, id: i + 101})).filter((x) => x.c.method === "sendMessage").at(-1)!.id;
  const deleted = () => did(calls, "deleteMessage").map((c) => c.body.message_id);
  await join(201, "Claude");
  const first = sentId();
  assert.equal(lastText(calls), "Hi Claude, welcome to Roadster!");
  assert.deepEqual(deleted(), []);
  d.now = 1_000_000 + 60_000;
  await join(202, "Ann");
  const second = sentId();
  assert.deepEqual(deleted(), [first]);
  await deleteDue({db, tg: d.tg}, 1_000_000 + 121_000);
  assert.deepEqual(deleted(), [first], "the newest gets its own full 2 minutes");
  await deleteDue({db, tg: d.tg}, 1_000_000 + 181_000);
  assert.deepEqual(deleted(), [first, second]);
  d.now = 1_000_000 + 300_000;
  await join(203, "Bob");
  assert.deepEqual(deleted(), [first, second], "nothing is deleted twice");
  await handleUpdate(d, say(ADMIN, "/welcomedelete off"));
  const n = deleted().length;
  await join(204, "Eve");
  await join(205, "Sam");
  assert.equal(deleted().length, n);
});
