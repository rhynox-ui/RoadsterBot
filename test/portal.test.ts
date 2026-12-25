import assert from "node:assert/strict";
import {test} from "node:test";
import {handleUpdate, type Deps} from "../src/bot";
import {clearAdminCache, clearSettingsCache, guardCron, saveSettings} from "../src/guard";
import {channelArg} from "../src/portal";
import {env, fakeClient, fakeTelegram, memoryD1} from "./helpers";

const GROUP = "-1001";
const CHANNEL = "-1007777777";
const ADMIN = 42;
const USER = 7;
const T = 1_000_000;

function setup(o: {channelAdmin?: boolean; canInvite?: boolean; status?: string} = {}) {
  clearSettingsCache();
  clearAdminCache();
  const db = memoryD1();
  const {tg, calls} = fakeTelegram({
    admins: [ADMIN],
    fail: (m, b) => {
      if (m === "getChat") return b.chat_id === "@roadportal" ? {ok: true, result: {id: Number(CHANNEL), type: "channel", title: "Roadster Portal"}} : {ok: false, description: "chat not found"};
      if (m === "createChatInviteLink") return o.canInvite === false ? {ok: false, description: "not enough rights"} : {ok: true, result: {invite_link: `https://t.me/+one${calls.length}`}};
      if (m === "getChatMember" && String(b.chat_id) === CHANNEL && o.channelAdmin === false) return {ok: true, result: {status: "member"}};
      if (m === "getChatMember" && b.user_id === USER) return {ok: true, result: {status: o.status ?? "left"}};
      return null;
    },
  });
  const d: Deps = {env: env(db), db, tg, client: fakeClient({}).client, now: T};
  const chat = {id: Number(GROUP), type: "supergroup", title: "Roadster VIP"};
  const group = (from: number, text: string) => handleUpdate(d, {message: {message_id: 9, chat, from: {id: from}, text}});
  const start = (arg = `v${GROUP}`) => handleUpdate(d, {message: {message_id: 1, chat: {id: USER, type: "private"}, from: {id: USER}, text: `/start ${arg}`}});
  const tap = (i: number, from = USER) => handleUpdate(d, {callback_query: {id: "q", from: {id: from}, data: `pv:${GROUP}:${i}`, message: {message_id: 30, chat: {id: from}}}});
  const answer = async () => (await db.prepare("SELECT answer FROM captchas WHERE chat_id = ?").bind(`p:${GROUP}`).first<{answer: number}>())!.answer;
  const last = (to: string | number) => calls.filter((c) => c.method === "sendMessage" && String(c.body.chat_id) === String(to)).at(-1)?.body;
  const did = (m: string) => calls.filter((c) => c.method === m);
  return {d, db, calls, chat, group, start, tap, answer, last, did};
}

test("channel names", () => {
  assert.equal(channelArg("@roadportal"), "@roadportal");
  assert.equal(channelArg("https://t.me/roadportal"), "@roadportal");
  assert.equal(channelArg("-1001234567"), "-1001234567");
  for (const x of [undefined, "", "roadportal", "@a", "https://t.me/+abc", "-5"]) assert.equal(channelArg(x), null);
});

test("portal: post with a button, emoji in private, a link that works once for ten minutes", async () => {
  const x = setup();
  await x.group(ADMIN, "/portal @roadportal");
  const post = x.last(CHANNEL)!;
  assert.match(post.text, /Roadster VIP[\s\S]*never ask for your phone number/);
  assert.equal(post.reply_markup.inline_keyboard[0][0].url, `https://t.me/RoadsterBuyBot?start=v${GROUP}`);
  assert.match(x.last(GROUP)!.text, /Portal is on/);
  await x.start();
  assert.match(x.last(USER)!.text, /Tap the <b>/);
  const right = await x.answer();
  const links = x.did("createChatInviteLink").length;
  await x.tap(right);
  const link = x.did("createChatInviteLink").at(-1)!.body;
  assert.equal(x.did("createChatInviteLink").length, links + 1);
  assert.equal(link.member_limit, 1);
  assert.equal(link.expire_date, T / 1000 + 600);
  assert.match(x.did("editMessageText").at(-1)!.body.reply_markup.inline_keyboard[0][0].url, /^https:\/\/t\.me\/\+one/);
  await x.tap(right);
  assert.equal(x.did("createChatInviteLink").length, links + 1, "a second tap gives no second link");
  // Joining with it: no second check in the group, but someone else with the link is checked.
  await saveSettings(x.db, GROUP, {verify: true}, T);
  const join = (id: number) => handleUpdate(x.d, {message: {message_id: 3, chat: x.chat, from: {id}, new_chat_members: [{id, first_name: "N"}]}});
  await join(USER);
  assert.equal(x.did("restrictChatMember").length, 0);
  await join(88);
  assert.equal(x.did("restrictChatMember").length, 1);
});

test("wrong emoji: no link, and a minute's wait; an old check just ends", async () => {
  const x = setup();
  await x.group(ADMIN, "/portal @roadportal");
  const links = x.did("createChatInviteLink").length;
  await x.start();
  await x.tap(((await x.answer()) + 1) % 6);
  assert.match(x.did("editMessageText").at(-1)!.body.text, /wrong emoji/);
  await x.start();
  assert.match(x.last(USER)!.text, /Wait a minute/);
  x.d.now = T + 61_000;
  await x.start();
  const right = await x.answer();
  await guardCron({db: x.db, tg: x.d.tg}, T + 10 * 60_000);
  assert.equal(x.did("banChatMember").length, 0, "nobody is removed for an unfinished private check");
  x.d.now = T + 10 * 60_000;
  await x.tap(right);
  assert.equal(x.did("createChatInviteLink").length, links);
});

test("no links for groups without a portal, removed people or after /portal off", async () => {
  const none = setup();
  await none.start();
  assert.match(none.last(USER)!.text, /no longer active/);
  await none.start("v-100555");
  assert.equal(none.did("createChatInviteLink").length, 0);
  const banned = setup({status: "kicked"});
  await banned.group(ADMIN, "/portal @roadportal");
  await banned.start();
  assert.match(banned.last(USER)!.text, /can't join/);
  const off = setup();
  await off.group(ADMIN, "/portal @roadportal");
  await off.start();
  const right = await off.answer();
  await off.group(ADMIN, "/portal off");
  const n = off.did("createChatInviteLink").length;
  await off.tap(right);
  assert.equal(off.did("createChatInviteLink").length, n);
});

test("who may open a portal: group admins who also run the channel, and the bot needs invite rights", async () => {
  const a = setup();
  await a.group(USER, "/portal @roadportal");
  assert.match(a.last(GROUP)!.text, /Only admins/);
  const b = setup({channelAdmin: false});
  await b.group(ADMIN, "/portal @roadportal");
  assert.match(b.last(GROUP)!.text, /admin of that channel too/);
  assert.equal(b.last(CHANNEL), undefined);
  const c = setup({canInvite: false});
  await c.group(ADMIN, "/portal @roadportal");
  assert.match(c.last(GROUP)!.text, /Invite users via link/);
  assert.equal(c.last(CHANNEL), undefined);
  await c.group(ADMIN, "/portal");
  assert.match(c.last(GROUP)!.text, /Make a public channel/);
});
