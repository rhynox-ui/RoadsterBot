-- One row per (chat, token) the chat follows. token = lower-case address, or '*' = every memeko token.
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

-- Token facts read from the chain (and memeko launches).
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

-- DEX pools to watch. ok = 0 for pools whose swaps we can't read (Curve, Balancer).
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

-- When we last looked up a token's pools.
CREATE TABLE IF NOT EXISTS pool_scans (token TEXT PRIMARY KEY, scanned_at INTEGER NOT NULL);

-- Alerts already sent, so a buy is never posted twice.
CREATE TABLE IF NOT EXISTS sent (chat_id TEXT NOT NULL, log_key TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (chat_id, log_key));
CREATE INDEX IF NOT EXISTS sent_ts ON sent(ts);

-- Cursors, lock, small caches.
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, ts INTEGER NOT NULL DEFAULT 0);

-- Chats the bot was set up in (for titles in the private menu).
CREATE TABLE IF NOT EXISTS chats (chat_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', type TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0);
