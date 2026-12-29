CREATE TABLE IF NOT EXISTS wallet_tokens (
  address TEXT NOT NULL,
  token TEXT NOT NULL,
  PRIMARY KEY (address, token)
);
CREATE TABLE IF NOT EXISTS wallet_seen (
  address TEXT PRIMARY KEY,
  low INTEGER NOT NULL,
  high INTEGER NOT NULL
);
