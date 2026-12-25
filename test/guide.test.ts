import assert from "node:assert/strict";
import {test} from "node:test";
import {GROUP_COMMANDS, handleUpdate, type Deps} from "../src/bot";
import {GUARD_COMMANDS} from "../src/guard";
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
  for (const c of [...GROUP_COMMANDS, ...GUARD_COMMANDS]) {
    if (c.command === "help") continue;
    assert.ok(all.includes(`/${c.command}`), `/${c.command} missing from the guide`);
  }
});

test("/help shows the topic menu in groups and private; buttons open pages in place", async () => {
  const {d, calls} = setup();
  await handleUpdate(d, {message: {message_id: 1, chat: {id: GROUP, type: "supergroup", title: "G"}, from: {id: USER}, text: "/help"}});
  const sent = calls.filter((c) => c.method === "sendMessage").at(-1)!;
  assert.match(sent.body.text, /guide/);
  assert.ok(sent.body.reply_markup.inline_keyboard.flat().some((b: any) => b.callback_data === "h:protect"));
  await handleUpdate(d, {callback_query: {id: "q", from: {id: USER}, data: "h:protect", message: {message_id: 55, chat: {id: GROUP}}}});
  const edit = calls.filter((c) => c.method === "editMessageText").at(-1)!;
  assert.equal(edit.body.message_id, 55);
  assert.equal(edit.body.chat_id, String(GROUP));
  assert.match(edit.body.text, /Protection/);
  await handleUpdate(d, {message: {message_id: 2, chat: {id: USER, type: "private"}, from: {id: USER}, text: "/help"}});
  assert.ok(calls.filter((c) => c.method === "sendMessage").at(-1)!.body.reply_markup.inline_keyboard.length > 3);
});
