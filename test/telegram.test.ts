import assert from "node:assert/strict";
import {test} from "node:test";
import {Telegram} from "../src/telegram";

test("default fetch works like on Cloudflare (no 'Illegal invocation')", async () => {
  const orig = globalThis.fetch;
  // Cloudflare's fetch throws when `this` is some other object.
  globalThis.fetch = function (this: unknown) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation: function called with incorrect `this` reference.");
    return Promise.resolve(new Response(JSON.stringify({ok: true, result: true})));
  } as typeof fetch;
  try {
    const r = await new Telegram("t").call("getMe", {});
    assert.equal(r.ok, true, r.description);
  } finally {
    globalThis.fetch = orig;
  }
});
