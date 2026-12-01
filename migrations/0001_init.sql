CREATE TABLE items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  bot_message_id INTEGER,
  url TEXT,
  title TEXT,
  raw_text TEXT,
  summary TEXT,
  candidate_tags TEXT,            -- JSON array
  selected_tag TEXT,
  importance TEXT,                -- 高 / 中 / 低
  status TEXT NOT NULL DEFAULT '未摘要',  -- 待確認 / 已歸檔 / 未摘要
  awaiting_screenshot INTEGER NOT NULL DEFAULT 0,
  notion_page_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (chat_id, message_id)
);
CREATE INDEX idx_items_status_created ON items (status, created_at);
