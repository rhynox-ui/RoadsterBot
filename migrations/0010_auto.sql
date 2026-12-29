-- Auto buy: what a pasted token address buys without asking (src/trade/auto.ts). Off until the person turns it on.
CREATE TABLE IF NOT EXISTS auto_buy (
  user_id TEXT PRIMARY KEY,
  active INTEGER NOT NULL DEFAULT 0,
  amt TEXT NOT NULL DEFAULT '',
  own TEXT NOT NULL DEFAULT '',
  slip INTEGER NOT NULL DEFAULT 500,
  wallets INTEGER NOT NULL DEFAULT 0
);
