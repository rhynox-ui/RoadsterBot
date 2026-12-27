import assert from "node:assert/strict";
import {test} from "node:test";
import {handleUpdate, type Deps} from "../src/bot";
import {setMeta} from "../src/db";
import {PACKS, stickerCron} from "../src/stickers";
import {Telegram} from "../src/telegram";
import {env, fakeClient, memoryD1, mockFetch} from "./helpers";

function setup(o: {fail?: string; exists?: boolean} = {}) {
  const db = memoryD1(), calls: {method: string; url: string; init: any}[] = [];
  const f = (async (url: string, init: any) => {
    const method = String(url).split("/").pop()!.split("?")[0];
    calls.push({method, url: String(url), init});
    const ok = (result: unknown) => new Response(JSON.stringify({ok: true, result}));
    if (method === "getMe") return ok({username: "RoadcoreBot"});
    if (method === "getStickerSet") return o.exists ? ok({}) : new Response(JSON.stringify({ok: false, description: "STICKERSET_INVALID"}));
    if (method === "getChatAdministrators") return ok([{status: "administrator", user: {id: 5}}, {status: "creator", user: {id: 42}}]);
    if (method === "createNewStickerSet") return o.fail ? new Response(JSON.stringify({ok: false, description: o.fail})) : ok(true);
    return ok({message_id: 1});
  }) as unknown as typeof fetch;
  const tg = new Telegram("tok", f), m = mockFetch({"/stickers/": "form"});
  const d: Deps = {env: env(db), db, tg, client: fakeClient({}).client, now: Date.now()};
  const made = () => calls.filter((c) => c.method === "createNewStickerSet");
  const say = async (chat: object) => {
    await handleUpdate(d, {message: {message_id: 9, chat, from: {id: 7}, text: "/stickers"}});
    return JSON.parse(calls.filter((c) => c.method === "sendMessage").at(-1)!.init.body);
  };
  return {db, tg, made, say, ...m};
}

test("both packs are made once, for the group's creator, and /stickers links them", async () => {
  const s = setup();
  try {
    await stickerCron(s);
    assert.equal(s.made().length, 0, "waits until the group is known");
    await setMeta(s.db, "news:home", "-100777");
    assert.match((await s.say({id: 7, type: "private"})).text, /being made/);
    for (let i = 0; i < 4; i++) await stickerCron(s);
    assert.equal(s.made().length, 2);
    assert.match(s.made()[0].url, /\?user_id=42$/);
    assert.match(s.made()[0].init.headers["content-type"], /^multipart\/form-data; boundary=/);
    const b = await s.say({id: -1001, type: "supergroup"});
    assert.deepEqual(b.reply_markup.inline_keyboard.flat().map((x: any) => x.url), PACKS.map((p) => `https://t.me/addstickers/${p.name}`));
  } finally { s.restore(); }
});

test("an error is tried again only after a while, and an existing pack isn't made twice", async () => {
  const s = setup({fail: "bad"});
  try {
    await setMeta(s.db, "news:home", "-1");
    const t = Date.now();
    for (let i = 0; i < 5; i++) await stickerCron(s, t + i * 60_000);
    assert.equal(s.made().length, 2, "one try for each pack");
    await stickerCron(s, t + 20 * 60_000);
    assert.equal(s.made().length, 3);
  } finally { s.restore(); }
  const e = setup({exists: true});
  try {
    await setMeta(e.db, "news:home", "-1");
    await stickerCron(e); await stickerCron(e);
    assert.equal(e.made().length, 0);
  } finally { e.restore(); }
});
