ALTER TABLE items ADD COLUMN last_pushed_at TEXT;      -- 最近一次被推播／略過的時間（排序用）
ALTER TABLE items ADD COLUMN read_at TEXT;             -- 標記閱讀完畢的時間
ALTER TABLE items ADD COLUMN push_message_id INTEGER;  -- 最新推播卡的 Telegram message_id
-- 狀態新增「閱讀完畢」（status 為自由文字，無需改 schema）
