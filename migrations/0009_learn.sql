-- 學習收藏庫（/learn）：從「資源清單」類收藏（例如免費課程目錄）挑出想學的課，一門一筆。
-- 只存課程名稱與 30 字內摘要，不存課程連結；用 source_item_id 記得是從哪篇收藏來的（要看連結回原文章）。
-- 只存在 D1，不同步 Notion。status：待學／學習中／學完（「移除」直接刪列）。
CREATE TABLE learn_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  source_item_id INTEGER REFERENCES items(id),
  name TEXT NOT NULL,
  summary TEXT,
  status TEXT NOT NULL DEFAULT '待學',
  created_at TEXT NOT NULL,
  started_at TEXT,
  done_at TEXT
);
-- 同一篇來源裡同名的課只存一筆（重複存入會略過）
CREATE UNIQUE INDEX idx_learn_source_name ON learn_items (source_item_id, name);
CREATE INDEX idx_learn_status ON learn_items (status, created_at);
-- 第一次按「📚 挑課」時拆出的課程清單（JSON：[{name, summary}]），暫存起來，之後再按就不用重拆
ALTER TABLE items ADD COLUMN courses_json TEXT;
