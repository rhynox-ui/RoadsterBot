-- More than one trading wallet per person. Wallet 1 stays in trade_users, untouched; wallets 2 to 5 are here.
-- The bot makes these by itself (src/trade/store.ts), together with the column trades.w (which wallet made the trade).
CREATE TABLE IF NOT EXISTS trade_wallets (
  user_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  address TEXT NOT NULL,
  enc TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, n)
);
CREATE TABLE IF NOT EXISTS trade_active (
  user_id TEXT PRIMARY KEY,
  n INTEGER NOT NULL
);
