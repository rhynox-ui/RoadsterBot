import assert from "node:assert/strict";
import {createDecipheriv, createHmac, pbkdf2Sync} from "node:crypto";
import {test} from "node:test";
import {privateKeyToAccount} from "viem/accounts";
import {handleUpdate} from "../src/bot";
import {newPassword} from "../src/trade/lockedzip";
import {GROUP, setup, USER} from "./core";

type X = ReturnType<typeof setup>;
/** Opens the locked file the way ZIP apps do. Throws when the password is wrong or the file was changed. */
export function unzip(z: Buffer, password: string): string {
  assert.equal(z.readUInt32LE(0), 0x04034b50);
  assert.equal(z.readUInt16LE(8), 99);
  const [size, name, extra] = [z.readUInt32LE(18), z.readUInt16LE(26), z.readUInt16LE(28)];
  const b = z.subarray(30 + name + extra, 30 + name + extra + size);
  const k = pbkdf2Sync(password, b.subarray(0, 16), 1000, 66, "sha1");
  if (!k.subarray(64).equals(b.subarray(16, 18))) throw new Error("wrong password");
  const data = b.subarray(18, -10);
  assert.ok(createHmac("sha1", k.subarray(32, 64)).update(data).digest().subarray(0, 10).equals(b.subarray(-10)), "sealed");
  const out: Buffer[] = [];
  for (let i = 0; i * 16 < data.length; i++) {
    const n = Buffer.alloc(16);
    n.writeUInt32LE(i + 1);
    out.push(createDecipheriv("aes-256-ctr", k.subarray(0, 32), n).update(data.subarray(i * 16, i * 16 + 16)));
  }
  return Buffer.concat(out).toString();
}
const files = (x: X) => x.calls.filter((c) => c.method === "sendDocument");
const buf = async (c: any) => Buffer.from(await c.body.document.arrayBuffer());
async function check(x: X, csv: string, ns: number[]) {
  const ws = (await x.db.prepare("SELECT 1 AS n, address FROM trade_users WHERE user_id = ?1 UNION ALL SELECT n, address FROM trade_wallets WHERE user_id = ?1 ORDER BY n").bind(String(USER)).all<{n: number; address: string}>()).results!;
  const rows = csv.trim().split("\r\n").map((r) => r.split(","));
  assert.deepEqual(rows[0], ["Wallet", "Address", "Private key"]);
  assert.deepEqual(rows.slice(1).map((r) => Number(r[0])), ns);
  for (const [n, address, key] of rows.slice(1)) {
    assert.equal(address, ws.find((w) => w.n === Number(n))!.address);
    assert.equal(privateKeyToAccount(key as `0x${string}`).address, address, "the key opens this wallet");
  }
}

test("export all 20 in a locked file: right keys, opens only with its password, both messages go away", async () => {
  const x = setup();
  try {
    await x.say("/fleet");
    await x.tap("t:key");
    assert.ok(!/All my wallets/.test(JSON.stringify(x.calls.at(-1)!.body)), "not with one wallet");
    await x.tap("t:ft20");
    await x.tap("t:key");
    assert.match(JSON.stringify(x.calls.at(-1)!.body), /All my wallets in one file/);
    await x.tap("t:kx:a");
    assert.match(x.texts().at(-1)!, /keys of 20 wallets<\/b> \(1–20\)/);
    assert.equal(files(x).length, 0, "nothing before a choice");
    const from = x.calls.length;
    await x.tap("t:kz:a");
    const pass = /<code>([A-Z2-9-]{27})<\/code>/.exec(x.texts().find((t) => /password of your file/.test(t))!)![1];
    const [f] = files(x);
    assert.match(f.body.document.name, /^roadster-wallets-\d{4}-\d\d-\d\d\.zip$/);
    const zip = await buf(f);
    if (process.env.KEEP_ZIP) (await import("node:fs")).writeFileSync(process.env.KEEP_ZIP, zip), (await import("node:fs")).writeFileSync(`${process.env.KEEP_ZIP}.pw`, pass);
    await check(x, unzip(zip, pass), Array.from({length: 20}, (_, i) => i + 1));
    assert.throws(() => unzip(zip, newPassword()));
    assert.ok(!zip.includes("0x") && !JSON.stringify(f.body.caption).includes(pass), "no key and no password with the file");
    assert.ok(!x.calls.slice(from).some((c) => /0x[0-9a-f]{64}/.test(JSON.stringify(c.body))), "no key in any message");
    assert.equal((await x.db.prepare("SELECT COUNT(*) AS n FROM cleanup WHERE chat_id = ?").bind(String(USER)).first<{n: number}>())!.n, 2);
  } finally {
    x.web.restore();
  }
});

test("export the ticked ones as a plain CSV; never in a group, never for somebody else", async () => {
  const x = setup();
  try {
    await x.say("/fleet");
    await x.tap("t:ft5");
    await x.tap("t:kx:s");
    assert.match(String(x.calls.filter((c) => c.method === "answerCallbackQuery").at(-1)!.body.text), /Tick the wallets/);
    await x.tap("t:f+2");
    await x.tap("t:f+4");
    await x.tap("t:kx:s");
    await x.tap("t:kc:s");
    assert.match(files(x)[0].body.caption, /2 wallets \(2, 4\)[\s\S]*NOT locked/);
    await check(x, (await buf(files(x)[0])).toString(), [2, 4]);
    await x.tap("t:kc:a", {message: {message_id: 5, chat: {id: Number(GROUP), type: "supergroup"}}});
    await x.tap("t:kc:a", {from: {id: 99}});
    assert.equal(files(x).length, 1);
    // Another person gets only their own wallet.
    await handleUpdate(x.d, {callback_query: {id: "o", from: {id: 43}, data: "t:kc:a", message: {message_id: 9, chat: {id: 43, type: "private"}}}});
    assert.equal((await buf(files(x)[1])).toString().trim().split("\r\n").length, 2);
    assert.equal(files(x)[1].body.chat_id, "43");
  } finally {
    x.web.restore();
  }
});

test("no password message, no file", async () => {
  const x = setup({fail: (m, b) => (m === "sendMessage" && /password of your file/.test(b.text) ? {ok: false} : null)});
  try {
    await x.say("/fleet");
    await x.tap("t:kz:a");
    assert.equal(files(x).length, 0);
    assert.match(x.texts().at(-1)!, /couldn't send the file/);
  } finally {
    x.web.restore();
  }
});
