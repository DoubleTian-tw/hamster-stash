-- 學習收藏庫手動新增與編輯：課程自己的連結（可空）；manual＝使用者自己輸入或改過的課。
-- source_item_id 在 0009 本來就可為空（沒有來源文章的手動課程直接存 NULL），不需要重建資料表。
ALTER TABLE learn_items ADD COLUMN url TEXT;
ALTER TABLE learn_items ADD COLUMN manual INTEGER NOT NULL DEFAULT 0;
-- 「同一篇來源同名只存一筆」只管 AI 挑課存入（manual=0）；手動新增時使用者選了「還是存」，同名可以並存
DROP INDEX idx_learn_source_name;
CREATE UNIQUE INDEX idx_learn_source_name ON learn_items (source_item_id, name) WHERE manual = 0;
