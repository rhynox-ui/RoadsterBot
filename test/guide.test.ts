import assert from "node:assert/strict";
import {test} from "node:test";
import {GROUP_COMMANDS, handleUpdate, type Deps, helpText} from "../src/bot";
import {GUIDE, guideMenu, guidePage} from "../src/guide";
import {env, fakeClient, fakeTelegram, memoryD1} from "./helpers";

const ADMIN = 42;
const USER = 7;
const GROUP = -1001;

function setup() {
  const db = memoryD1();
  const {tg, calls} = fakeTelegram({admins: [ADMIN]});
  const d: Deps = {env: env(db), db, tg, client: fakeClient({}).client};
  return {d, calls};
}

test("every guide page fits one Telegram message and has valid buttons", () => {
  const menu = guideMenu();
  const keys = menu.markup.inline_keyboard.flat().map((b) => b.callback_data);
  for (const p of GUIDE) {
    assert.ok(keys.includes(`h:${p.key}`), `menu has ${p.key}`);
    const page = guidePage(p.key)!;
    assert.ok(page.text.length < 4096, `${p.key} is ${page.text.length} chars`);
    for (const b of page.markup.inline_keyboard.flat()) assert.ok(Buffer.byteLength(b.callback_data) <= 64);
    // Simple HTML check: tags Telegram accepts, all closed.
    const tags = [...page.text.matchAll(/<(\/?)(\w+)[^>]*>/g)];
    for (const [, , t] of tags) assert.ok(["b", "code", "i"].includes(t), `${p.key}: <${t}>`);
    for (const t of ["b", "code"]) assert.equal((page.text.match(new RegExp(`<${t}>`, "g")) ?? []).length, (page.text.match(new RegExp(`</${t}>`, "g")) ?? []).length, `${p.key}: <${t}> closed`);
  }
  assert.equal(guidePage("nope"), null);
});

test("every command in the menu is explained in the guide", () => {
  const all = GUIDE.map((p) => p.lines.join("\n")).join("\n");
  for (const c of GROUP_COMMANDS) {
    if (c.command === "help") continue;
    assert.ok(all.includes(`/${c.command}`), `/${c.command} missing from the guide`);
  }
});

test("/help shows the topic menu in groups and private; buttons open pages in place", async () => {
  const {d, calls} = setup();
  await handleUpdate(d, {message: {message_id: 1, chat: {id: GROUP, type: "supergroup", title: "G"}, from: {id: USER}, text: "/help"}});
  const sent = calls.filter((c) => c.method === "sendMessage").at(-1)!;
  assert.match(sent.body.text, /guide/);
  assert.ok(sent.body.reply_markup.inline_keyboard.flat().some((b: any) => b.callback_data === "h:look"));
  await handleUpdate(d, {callback_query: {id: "q", from: {id: USER}, data: "h:look", message: {message_id: 55, chat: {id: GROUP}}}});
  const edit = calls.filter((c) => c.method === "editMessageText").at(-1)!;
  assert.equal(edit.body.message_id, 55);
  assert.equal(edit.body.chat_id, String(GROUP));
  assert.match(edit.body.text, /How alerts look/);
  await handleUpdate(d, {message: {message_id: 2, chat: {id: USER, type: "private"}, from: {id: USER}, text: "/help"}});
  assert.ok(calls.filter((c) => c.method === "sendMessage").at(-1)!.body.reply_markup.inline_keyboard.length === 4);
});

test("a simple buy bot: a short menu, no raids or group tools, and X links or old commands get no reply", async () => {
  assert.deepEqual(GROUP_COMMANDS.map((c) => c.command), ["add", "remove", "list", "minbuy", "media", "emoji", "sells", "leaderboard", "filter", "filters", "pause", "resume", "test", "settings", "help"]);
  assert.doesNotMatch([helpText(), ...GUIDE.flatMap((p) => p.lines), guideMenu().text].join("\n"), /raid|protect|antilink|\/ban|\/warn|captcha/i);
  const {d, calls} = setup();
  for (const text of ["https://x.com/Roadcoredao/status/123456789", "/raid https://x.com/a/status/123456789", "/protect", "hello"]) {
    await handleUpdate(d, {message: {message_id: 1, chat: {id: GROUP, type: "supergroup", title: "G"}, from: {id: USER}, text}});
  }
  assert.equal(calls.filter((c) => c.method !== "getMe").length, 0);
});

test("added to a group: one hello that says how to start, no admin rights asked", async () => {
  const {d, calls} = setup();
  const upd = (a: string, b: string) => ({my_chat_member: {chat: {id: GROUP, type: "supergroup", title: "G"}, old_chat_member: {status: a}, new_chat_member: {status: b}}});
  await handleUpdate(d, upd("left", "member"));
  await handleUpdate(d, upd("member", "administrator"));
  const said = calls.filter((c) => c.method === "sendMessage");
  assert.equal(said.length, 1);
  assert.match(said[0].body.text, /\/add/);
});
