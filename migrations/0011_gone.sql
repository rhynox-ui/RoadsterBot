-- Deleted wallets, kept for 30 days so they can be brought back (src/trade/remove.ts). Trades of a deleted wallet get w = -id.
CREATE TABLE IF NOT EXISTS trade_gone (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  address TEXT NOT NULL,
  enc TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS trade_gone_user ON trade_gone(user_id);
