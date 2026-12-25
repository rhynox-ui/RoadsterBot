// The database tables. The bot creates them itself on first start, so deploying
// from the Cloudflare dashboard needs no extra step. Kept equal to the migrations/ files by a test.
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS watches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  token TEXT NOT NULL,
  symbol TEXT NOT NULL DEFAULT '',
  min_usd REAL NOT NULL DEFAULT 0,
  whale_usd REAL NOT NULL DEFAULT 1000,
  emoji TEXT NOT NULL DEFAULT '🟢',
  step_usd REAL NOT NULL DEFAULT 10,
  media_type TEXT,
  media_id TEXT,
  sells INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'all',
  paused INTEGER NOT NULL DEFAULT 0,
  show_price INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  UNIQUE (chat_id, token)
);
CREATE INDEX IF NOT EXISTS watches_token ON watches(token);
CREATE TABLE IF NOT EXISTS tokens (
  address TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  symbol TEXT NOT NULL DEFAULT '',
  decimals INTEGER NOT NULL DEFAULT 18,
  supply TEXT NOT NULL DEFAULT '0',
  memeko INTEGER NOT NULL DEFAULT 0,
  pair TEXT,
  graduated INTEGER NOT NULL DEFAULT 0,
  v_eth TEXT,
  v_token TEXT,
  target TEXT,
  vault TEXT,
  launch_block INTEGER,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS tokens_symbol ON tokens(symbol);
CREATE TABLE IF NOT EXISTS pools (
  address TEXT PRIMARY KEY,
  token0 TEXT,
  token1 TEXT,
  dex TEXT NOT NULL DEFAULT '',
  ok INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS pools_t0 ON pools(token0);
CREATE INDEX IF NOT EXISTS pools_t1 ON pools(token1);
CREATE TABLE IF NOT EXISTS pool_scans (token TEXT PRIMARY KEY, scanned_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sent (chat_id TEXT NOT NULL, log_key TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (chat_id, log_key));
CREATE INDEX IF NOT EXISTS sent_ts ON sent(ts);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, ts INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS chats (chat_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', type TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0);
`;

export const schemaStatements = () =>
  SCHEMA.split(";")
    .map((s) => s.trim())
    .filter(Boolean);

/** Columns added later (migrations/0002...). Added one by one; "already there" is fine. */
export const ADDED_COLUMNS = [
  "ALTER TABLE watches ADD COLUMN show_mcap INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE watches ADD COLUMN show_holders INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE watches ADD COLUMN ignore_mev INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE watches ADD COLUMN min_mcap REAL NOT NULL DEFAULT 0",
  "ALTER TABLE watches ADD COLUMN max_mcap REAL NOT NULL DEFAULT 0",
  "ALTER TABLE watches ADD COLUMN links TEXT NOT NULL DEFAULT '[]'",
];

async function addColumns(db: D1Database) {
  for (const sql of ADDED_COLUMNS) {
    try {
      await db.prepare(sql).run();
    } catch (e) {
      if (!/duplicate column/i.test(String((e as Error)?.message ?? e))) throw e;
    }
  }
}

/** Tables added later (migrations/0003...). */
export const ADDED_TABLES = `
CREATE TABLE IF NOT EXISTS raids (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  tweet_id TEXT NOT NULL,
  tweet_url TEXT NOT NULL,
  t_likes INTEGER NOT NULL DEFAULT 0,
  t_retweets INTEGER NOT NULL DEFAULT 0,
  t_replies INTEGER NOT NULL DEFAULT 0,
  t_bookmarks INTEGER NOT NULL DEFAULT 0,
  likes INTEGER NOT NULL DEFAULT 0,
  retweets INTEGER NOT NULL DEFAULT 0,
  replies INTEGER NOT NULL DEFAULT 0,
  bookmarks INTEGER NOT NULL DEFAULT 0,
  message_id INTEGER,
  lock INTEGER NOT NULL DEFAULT 0,
  saved_perms TEXT,
  started_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS raids_active ON raids(status, chat_id);
`;

/** Group tools tables (migrations/0004). */
export const GROUP_TABLES = `
CREATE TABLE IF NOT EXISTS groups (
  chat_id TEXT PRIMARY KEY,
  settings TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS warns (
  chat_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  reasons TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, user_id)
);
CREATE TABLE IF NOT EXISTS notes (
  chat_id TEXT NOT NULL,
  name TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  media_type TEXT,
  media_id TEXT,
  PRIMARY KEY (chat_id, name)
);
CREATE TABLE IF NOT EXISTS filters (
  chat_id TEXT NOT NULL,
  keyword TEXT NOT NULL,
  reply TEXT NOT NULL,
  PRIMARY KEY (chat_id, keyword)
);
CREATE TABLE IF NOT EXISTS schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  text TEXT NOT NULL,
  every_min INTEGER NOT NULL,
  next_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS schedules_due ON schedules(next_at);
CREATE TABLE IF NOT EXISTS captchas (
  chat_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  answer INTEGER NOT NULL,
  message_id INTEGER,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, user_id)
);
CREATE TABLE IF NOT EXISTS flood (
  chat_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (chat_id, user_id)
);
CREATE TABLE IF NOT EXISTS cleanup (
  chat_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id)
);
CREATE INDEX IF NOT EXISTS cleanup_at ON cleanup(at);
`;

const statements = (sql: string) =>
  sql
    .split(";")
    .map((x) => x.trim())
    .filter(Boolean);

let ready: Promise<void> | null = null;

/** Creates any missing tables, once per Worker instance. */
export function ensureSchema(db: D1Database): Promise<void> {
  ready ??= db
    .batch(schemaStatements().map((s) => db.prepare(s)))
    .then(() => addColumns(db))
    .then(() => db.batch([...statements(ADDED_TABLES), ...statements(GROUP_TABLES)].map((x) => db.prepare(x))))
    .then(() => undefined)
    .catch((e) => {
      ready = null;
      throw e;
    });
  return ready;
}
