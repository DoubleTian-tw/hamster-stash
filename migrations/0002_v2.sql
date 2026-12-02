-- 重建 items：移除 UNIQUE(chat_id, message_id)（一則訊息可含多個連結），改用 src_key 去重；新增結構化摘要欄位。
CREATE TABLE items_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  src_key TEXT NOT NULL UNIQUE,   -- chat:message:index，防 Telegram 重送
  bot_message_id INTEGER,
  url TEXT,
  url_norm TEXT,                  -- 正規化網址（去追蹤參數），用於去重
  platform TEXT,                  -- Threads / IG / FB / 其他
  title TEXT,
  raw_text TEXT,
  summary TEXT,                   -- 舊版摘要；新版等同 one_liner
  one_liner TEXT,
  key_points TEXT,                -- JSON array
  list_items TEXT,                -- JSON array
  cautions TEXT,                  -- JSON array
  is_truncated INTEGER NOT NULL DEFAULT 0,
  candidate_tags TEXT,
  selected_tag TEXT,
  importance TEXT,
  status TEXT NOT NULL DEFAULT '未摘要',
  awaiting_screenshot INTEGER NOT NULL DEFAULT 0,  -- needsScreenshot
  notion_page_id TEXT,
  created_at TEXT NOT NULL
);
INSERT INTO items_new (id,chat_id,message_id,src_key,bot_message_id,url,url_norm,title,raw_text,summary,candidate_tags,selected_tag,importance,status,awaiting_screenshot,notion_page_id,created_at)
  SELECT id,chat_id,message_id,chat_id||':'||message_id||':0',bot_message_id,url,url,title,raw_text,summary,candidate_tags,selected_tag,importance,status,awaiting_screenshot,notion_page_id,created_at FROM items;
DROP TABLE items;
ALTER TABLE items_new RENAME TO items;
CREATE INDEX idx_items_status_created ON items (status, created_at);
CREATE INDEX idx_items_url_norm ON items (url_norm);
CREATE INDEX idx_items_bot_message ON items (chat_id, bot_message_id);

-- 待指派內容：沒按按鈕就靜置，cron 清除 7 天前的紀錄
CREATE TABLE pending_inputs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  kind TEXT NOT NULL,             -- text / photo
  content TEXT,
  file_id TEXT,
  created_at TEXT NOT NULL
);
