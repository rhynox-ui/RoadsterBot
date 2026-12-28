-- Who brought whom to trading. The share of each trade is kept on the trade itself (trades.ref_*, src/trade/store.ts).
CREATE TABLE IF NOT EXISTS trade_refs (
  user_id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  ref_by TEXT NOT NULL DEFAULT '',
  joined_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS trade_refs_by ON trade_refs(ref_by);
