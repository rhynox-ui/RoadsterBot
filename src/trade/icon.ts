// A picture made from the token address, for tokens without a logo, so every card shows one.
// Pure Node (zlib only), returns a PNG. Algorithm: classic Ethereum "blockies".
import {deflateSync} from "node:zlib";

const seed = new Int32Array(4);
function seedrand(s: string) {
  seed.fill(0);
  for (let i = 0; i < s.length; i++) seed[i % 4] = ((seed[i % 4]! << 5) - seed[i % 4]! + s.charCodeAt(i)) | 0;
}
function rand(): number {
  const t = seed[0]! ^ (seed[0]! << 11);
  seed[0] = seed[1]!;
  seed[1] = seed[2]!;
  seed[2] = seed[3]!;
  seed[3] = seed[3]! ^ (seed[3]! >> 19) ^ t ^ (t >> 8);
  return (seed[3]! >>> 0) / 4294967296;
}
function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}
function createColor(): [number, number, number] {
  const h = Math.floor(rand() * 360);
  const s = rand() * 0.6 + 0.4;
  const l = (rand() + rand() + rand() + rand()) * 0.25;
  return hslToRgb(h, s, l);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

/** A PNG identicon for an address. `grid` cells per side, each `scale` px. */
export function identiconPng(address: string, grid = 8, scale = 32): Buffer {
  seedrand(address.toLowerCase());
  const color = createColor();
  const bg = createColor();
  const spot = createColor();
  const dataWidth = Math.ceil(grid / 2);
  const cells: number[] = [];
  for (let y = 0; y < grid; y++) {
    const row: number[] = [];
    for (let x = 0; x < dataWidth; x++) row.push(Math.floor(rand() * 2.3));
    const mirror = row.slice(0, grid - dataWidth).reverse();
    cells.push(...row, ...mirror);
  }
  const palette = [bg, color, spot];
  const size = grid * scale;
  const raw = Buffer.alloc((size * 3 + 1) * size);
  let o = 0;
  for (let y = 0; y < size; y++) {
    raw[o++] = 0; // filter: none
    const cy = Math.floor(y / scale);
    for (let x = 0; x < size; x++) {
      const cx = Math.floor(x / scale);
      const [r, g, b] = palette[cells[cy * grid + cx]!]!;
      raw[o++] = r;
      raw[o++] = g;
      raw[o++] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor RGB
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
