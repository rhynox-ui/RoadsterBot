-- Raids: one row per raid; one active raid per chat.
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
