// One file in a password-protected ZIP: AES-256, the "AE-2" format that 7-Zip, WinRAR and ZArchiver open.
// https://www.winzip.com/en/support/aes-encryption/

const u16 = (n: number) => [n & 255, (n >> 8) & 255];
const u32 = (n: number) => [...u16(n & 65535), ...u16(n >>> 16)];
const join = (...parts: (Uint8Array | number[])[]) => Uint8Array.from(parts.flatMap((p) => [...p]));
const bytes = (s: string) => new TextEncoder().encode(s);

export async function lockedZip(name: string, text: string, password: string, now = new Date()): Promise<Uint8Array> {
  const plain = bytes(text);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const base = await crypto.subtle.importKey("raw", bytes(password), "PBKDF2", false, ["deriveBits"]);
  // The format sets 1000 rounds, which is few: the password itself has to be strong (see newPassword).
  const keys = new Uint8Array(await crypto.subtle.deriveBits({name: "PBKDF2", hash: "SHA-1", salt, iterations: 1000}, base, 66 * 8));
  const aes = await crypto.subtle.importKey("raw", keys.slice(0, 32), "AES-CTR", false, ["encrypt"]);
  const mac = await crypto.subtle.importKey("raw", keys.slice(32, 64), {name: "HMAC", hash: "SHA-1"}, false, ["sign"]);
  const data = new Uint8Array(plain.length);
  // This format counts blocks from the other end than AES-CTR does, so each block gets its own counter.
  for (let i = 0; i * 16 < plain.length; i++) {
    const counter = new Uint8Array(16);
    counter.set(u32(i + 1));
    data.set(new Uint8Array(await crypto.subtle.encrypt({name: "AES-CTR", counter, length: 64}, aes, plain.slice(i * 16, i * 16 + 16))), i * 16);
  }
  const seal = new Uint8Array(await crypto.subtle.sign("HMAC", mac, data)).slice(0, 10);
  const body = join(salt, keys.slice(64, 66), data, seal);

  const file = bytes(name);
  const time = [...u16((now.getUTCHours() << 11) | (now.getUTCMinutes() << 5) | (now.getUTCSeconds() >> 1)), ...u16(((now.getUTCFullYear() - 1980) << 9) | ((now.getUTCMonth() + 1) << 5) | now.getUTCDate())];
  // AE-2, "AE", AES-256, not compressed.
  const extra = [...u16(0x9901), ...u16(7), ...u16(2), 0x41, 0x45, 3, ...u16(0)];
  // Version 5.1, encrypted, method 99 (AES), and no checksum: AE-2 leaves it out because it says something about the text.
  const common = [...u16(51), ...u16(1), ...u16(99), ...time, ...u32(0), ...u32(body.length), ...u32(plain.length), ...u16(file.length), ...u16(extra.length)];
  const local = join(u32(0x04034b50), common, file, extra, body);
  const central = join(u32(0x02014b50), u16(51), common, u16(0), u16(0), u16(0), u32(0), u32(0), file, extra);
  const end = join(u32(0x06054b50), u16(0), u16(0), u16(1), u16(1), u32(central.length), u32(local.length), u16(0));
  return join(local, central, end);
}

/** 24 letters and digits in groups, without the ones that look alike: about 118 bits. */
export function newPassword(): string {
  const abc = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const out: string[] = [];
  while (out.length < 24) for (const b of crypto.getRandomValues(new Uint8Array(32))) if (b < 248 && out.length < 24) out.push(abc[b % 31]);
  return out.join("").replace(/(.{6})(?!$)/g, "$1-");
}
