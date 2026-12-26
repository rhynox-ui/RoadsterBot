-- Trading (private chat). Only the trading part reads and writes these.
CREATE TABLE IF NOT EXISTS trade_users (
  user_id TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  enc TEXT NOT NULL,
  slippage INTEGER NOT NULL DEFAULT 500,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  req TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  side TEXT NOT NULL,
  token TEXT NOT NULL DEFAULT '',
  symbol TEXT NOT NULL DEFAULT '',
  decimals INTEGER NOT NULL DEFAULT 18,
  route TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'new',
  hash TEXT,
  nonce INTEGER,
  core TEXT NOT NULL DEFAULT '0',
  tokens TEXT NOT NULL DEFAULT '0',
  fee TEXT NOT NULL DEFAULT '0',
  fee_state TEXT NOT NULL DEFAULT '',
  message_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS trades_user ON trades(user_id, token);
CREATE INDEX IF NOT EXISTS trades_open ON trades(status);
CREATE TABLE IF NOT EXISTS trade_logos (
  token TEXT PRIMARY KEY,
  file_id TEXT NOT NULL,
  own INTEGER NOT NULL DEFAULT 0,
  ts INTEGER NOT NULL
);
