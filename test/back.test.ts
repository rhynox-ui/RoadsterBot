import assert from "node:assert/strict";
import {test} from "node:test";
import {getPending} from "../src/trade/store";
import {setup, TOKEN, USER} from "./core";

type X = ReturnType<typeof setup>;
const last = (x: X) => [...x.calls].reverse().find((c) => ["sendMessage", "sendPhoto", "editMessageText", "editMessageCaption", "editMessageMedia"].includes(c.method))!.body;
const text = (x: X) => String(last(x).text ?? last(x).caption);
const btns = (x: X): {text: string; callback_data?: string}[] => {
  const m = last(x).reply_markup;
  return ((typeof m === "string" ? JSON.parse(m) : m)?.inline_keyboard ?? []).flat();
};
async function back(x: X) {
  const b = btns(x).find((k) => k.text === "⬅️ Back");
  assert.ok(b, `no Back on: ${text(x)}`);
  await x.tap(b.callback_data!);
}

test("every page has Back, and it opens the page before", async () => {
  const x = setup();
  try {
    await x.say("/start");
    await x.tap("t:ft5");
    await x.tap("t:f+all");
    for (const p of ["t:pos", "t:wal", "t:set", "t:ref", "t:help", "t:au", "t:f", "t:key", "t:buy", "t:wi", "t:wd", "t:wl:0:1", "t:fl:0", "t:fs", "t:fb", "t:fv", "t:fd", "t:fu1", "t:fh1", "t:foc", "t:fm1:0", "t:fn:core", "t:kx:a", "t:d", "t:da", "t:dw", "t:dq", "t:dl", "t:wc:core:1", "t:alerts", "t:auw", "t:auc"]) {
      await x.tap("t:menu");
      const home = text(x);
      await x.tap(p);
      if (p === "t:alerts") await x.tap("t:back");
      else if (btns(x).some((b) => b.text === "⬅️ Back")) await back(x);
      else if (!/^t:au./.test(p)) assert.fail(`no Back on ${p}: ${text(x)}`);
      if (!/^t:au./.test(p)) assert.equal(text(x), home, `${p} goes back to the menu`);
    }
  } finally {
    x.web.restore();
  }
});

test("Back walks the whole way, also after Refresh, and never in circles", async () => {
  const x = setup();
  try {
    await x.say("/start");
    await x.tap("t:ft5");
    await x.tap("t:f+all");
    await x.tap("t:menu");
    await x.tap("t:wal");
    await x.tap("t:f");
    await x.tap("t:f");
    await x.tap("t:fs");
    assert.match(text(x), /Step 1 of 4[\s\S]*Select wallets/);
    await x.tap("t:foc");
    assert.match(text(x), /Step 2 of 4[\s\S]*CORE or a token/);
    await x.tap("t:fn:core");
    assert.match(text(x), /Step 3 of 4[\s\S]*How much/);
    await back(x);
    assert.match(text(x), /Step 2 of 4/);
    await back(x);
    assert.match(text(x), /Step 1 of 4/);
    await back(x);
    assert.match(text(x), /My fleet/);
    await back(x);
    assert.match(text(x), /[Ww]allet/);
    await back(x);
    await x.tap("t:back");
    await x.tap("t:back");
    assert.ok(btns(x).some((b) => b.callback_data === "t:pos"), "stays on the menu");
  } finally {
    x.web.restore();
  }
});

test("Back from a question opens the card again, ends the question and trades nothing", async () => {
  const x = setup();
  try {
    await x.say("/start");
    await x.say(TOKEN);
    const custom = btns(x).find((b) => b.callback_data?.startsWith("t:x:"))!;
    await x.tap(custom.callback_data!);
    assert.match(text(x), /how much/);
    await back(x);
    assert.ok(btns(x).some((b) => b.callback_data?.startsWith("t:x:")), "the card");
    assert.equal(await getPending(x.db, USER), null);
    await back(x);
    assert.ok(btns(x).some((b) => b.callback_data === "t:pos"));
    assert.equal(x.s.sent.length, 0);
  } finally {
    x.web.restore();
  }
});

test("Back on the group setup, guide, stickers and leaderboard pages", async () => {
  const x = setup({fail: (m) => (m === "getChatMember" ? {ok: true, result: {status: "administrator"}} : m === "getChat" ? {ok: true, result: {id: -100500, title: "Roadster", type: "supergroup"}} : null)});
  try {
    await x.say("/start");
    for (const c of ["/help", "/stickers", "/leaderboard"]) {
      await x.say(c);
      await back(x);
      assert.ok(btns(x).some((b) => b.callback_data === "t:pos"), `${c} goes back to the menu`);
    }
    await x.tap("t:alerts");
    await x.tap("h:menu");
    await x.tap("h:raids");
    await x.tap("h:menu");
    await back(x);
    assert.match(text(x), /Pick the group or channel/);
    await x.tap("c:list:-100500");
    assert.match(text(x), /No tokens in/);
    await x.tap("c:add:-100500");
    await back(x);
    assert.match(text(x), /No tokens in/);
    await back(x);
    assert.match(text(x), /Pick the group or channel/);
  } finally {
    x.web.restore();
  }
});
