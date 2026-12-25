import assert from "node:assert/strict";
import {test} from "node:test";
import worker from "../src/index";
import {webhookToken} from "../src/telegram";
import {env, memoryD1} from "./helpers";

const ctx = {waitUntil() {}, passThroughOnException() {}} as unknown as ExecutionContext;
const post = (token?: string) =>
  new Request("https://bot.example/telegram", {method: "POST", headers: token ? {"x-telegram-bot-api-secret-token": token} : {}, body: JSON.stringify({update_id: 1})});

test("webhook: secrets with any characters work; wrong or missing token is refused", async () => {
  const e = {...env(memoryD1()), TELEGRAM_WEBHOOK_SECRET: "my secret: with spaces & symbols!"};
  assert.equal((await worker.fetch(post(await webhookToken(e.TELEGRAM_WEBHOOK_SECRET)), e, ctx)).status, 200);
  assert.equal((await worker.fetch(post(e.TELEGRAM_WEBHOOK_SECRET), e, ctx)).status, 403);
  assert.equal((await worker.fetch(post(), e, ctx)).status, 403);
  assert.equal((await worker.fetch(post("x"), {...e, TELEGRAM_WEBHOOK_SECRET: ""}, ctx)).status, 403);
});
