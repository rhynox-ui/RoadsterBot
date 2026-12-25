// D1 helpers.
import type {Watch} from "./format";

export async function getMeta(db: D1Database, key: string): Promise<{value: string; ts: number} | null> {
  return (await db.prepare("SELECT value, ts FROM meta WHERE key = ?").bind(key).first<{value: string; ts: number}>()) ?? null;
}

export async function setMeta(db: D1Database, key: string, value: string, ts = Date.now()) {
  await db
    .prepare("INSERT INTO meta (key, value, ts) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, ts = excluded.ts")
    .bind(key, value, ts)
    .run();
}

/** Cached JSON value; `load` runs when missing or older than `maxAgeMs`. Falls back to the old value on errors. */
export async function cached<T>(db: D1Database, key: string, maxAgeMs: number, load: () => Promise<T | null>, now = Date.now()): Promise<T | null> {
  const row = await getMeta(db, `c:${key}`);
  if (row && now - row.ts < maxAgeMs) return JSON.parse(row.value) as T;
  let v: T | null = null;
  try {
    v = await load();
  } catch {
    v = null;
  }
  if (v !== null) {
    await setMeta(db, `c:${key}`, JSON.stringify(v), now);
    return v;
  }
  return row ? (JSON.parse(row.value) as T) : null;
}

/** Simple lock so two runs never scan at the same time. */
export async function takeLock(db: D1Database, name: string, ttlMs: number, now = Date.now()): Promise<boolean> {
  await db.prepare("INSERT OR IGNORE INTO meta (key, value, ts) VALUES (?, '0', 0)").bind(`lock:${name}`).run();
  const r = await db
    .prepare("UPDATE meta SET value = ?, ts = ? WHERE key = ? AND CAST(value AS INTEGER) < ?")
    .bind(String(now + ttlMs), now, `lock:${name}`, now)
    .run();
  return (r.meta?.changes ?? 0) > 0;
}

export async function releaseLock(db: D1Database, name: string) {
  await db.prepare("UPDATE meta SET value = '0' WHERE key = ?").bind(`lock:${name}`).run();
}

export async function allWatches(db: D1Database): Promise<Watch[]> {
  return (await db.prepare("SELECT * FROM watches").all<Watch>()).results ?? [];
}

export async function chatWatches(db: D1Database, chatId: string): Promise<Watch[]> {
  return (await db.prepare("SELECT * FROM watches WHERE chat_id = ? ORDER BY created_at").bind(chatId).all<Watch>()).results ?? [];
}
