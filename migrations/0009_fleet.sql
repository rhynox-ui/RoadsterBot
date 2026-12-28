-- One owner, many wallets: which wallets are ticked, and every order that runs in several of them (src/trade/fleet.ts).
CREATE TABLE IF NOT EXISTS fleet_sel (
  user_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (user_id, n)
);
CREATE TABLE IF NOT EXISTS fleet_jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  plan TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  told INTEGER NOT NULL DEFAULT 0,
  message_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS fleet_one_open ON fleet_jobs(user_id) WHERE state = 'open';
CREATE TABLE IF NOT EXISTS fleet_items (
  job TEXT NOT NULL,
  n INTEGER NOT NULL,
  amt TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'wait',
  note TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (job, n)
);
