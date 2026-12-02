ALTER TABLE items ADD COLUMN original_url TEXT;  -- 使用者分享的原始網址（未去追蹤參數）
ALTER TABLE items ADD COLUMN notion_url TEXT;    -- Notion 頁面網址
UPDATE items SET original_url = url WHERE original_url IS NULL;
-- 狀態新增「已取消」（status 為自由文字，無需改 schema）
