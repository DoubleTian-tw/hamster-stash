-- 事件紀錄：回看機制的行為統計（有下文率、待讀量增減）。user_id 第一批固定寫 owner，留給多人版使用。
-- type：saved / archived / pushed / done / released / snoozed / revived / summarize_call
-- source：daily / read / weekly / manual
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  item_id INTEGER,
  type TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_events_type_created ON events (type, created_at);
CREATE INDEX idx_events_item ON events (item_id);
-- 狀態新增「已放生」（status 為自由文字，無需改 schema）
