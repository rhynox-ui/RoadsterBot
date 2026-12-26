// Keeps each person's wallet key encrypted (AES-256-GCM). The key comes from WALLET_SECRET plus a random salt per wallet,
// and is tied to the wallet address. Plain keys are never saved or logged.
import {createCipheriv, createDecipheriv, randomBytes, scryptSync} from "node:crypto";

const derive = (secret: string, salt: Buffer) => scryptSync(secret, salt, 32, {N: 16384, r: 8, p: 1});

/** "v1:salt:iv:tag:data", all base64. */
export function encryptKey(secret: string, key: `0x${string}`, address: string): string {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", derive(secret, salt), iv);
  c.setAAD(Buffer.from(address.toLowerCase()));
  const data = Buffer.concat([c.update(Buffer.from(key.slice(2), "hex")), c.final()]);
  return ["v1", ...[salt, iv, c.getAuthTag(), data].map((b) => b.toString("base64"))].join(":");
}

/** Throws when the text was changed, belongs to another wallet, or the secret is not the one it was saved with. */
export function decryptKey(secret: string, blob: string, address: string): `0x${string}` {
  const [v, ...rest] = blob.split(":");
  if (v !== "v1" || rest.length !== 4) throw new Error("bad key");
  const [salt, iv, tag, data] = rest.map((s) => Buffer.from(s, "base64"));
  const c = createDecipheriv("aes-256-gcm", derive(secret, salt), iv, {authTagLength: 16});
  c.setAAD(Buffer.from(address.toLowerCase()));
  c.setAuthTag(tag);
  return `0x${Buffer.concat([c.update(data), c.final()]).toString("hex")}`;
}
