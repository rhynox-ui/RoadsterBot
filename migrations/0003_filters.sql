-- Quick replies: /website, /x ... or the word on its own. One row per name in a chat.
CREATE TABLE IF NOT EXISTS filters (
  chat_id TEXT NOT NULL,
  keyword TEXT NOT NULL,
  reply TEXT NOT NULL,
  PRIMARY KEY (chat_id, keyword)
);
