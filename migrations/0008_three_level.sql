-- 短讀／中讀／長讀三級時長＋重要度規則（第 20 項）。
-- depth 欄位沿用，新值為 短讀／中讀／長讀；舊值（快讀／深讀／NULL）視為「尚未分類」，由 /sort all 重判（depth_rubric 3 起算）。
-- 內容類型：新聞資訊／資源清單／工具教學／工具介紹／概念課程／觀點心得（LLM 判斷）
ALTER TABLE items ADD COLUMN content_type TEXT;
-- 預估閱讀分鐘（程式依類型＋字數算出的整數；手動改等級時改為該級中位數）
ALTER TABLE items ADD COLUMN est_minutes INTEGER;
-- 工具教學照做的預估分鐘（其他類型為 0）
ALTER TABLE items ADD COLUMN hands_on_minutes INTEGER;
-- LLM 給重要度的一句話理由
ALTER TABLE items ADD COLUMN importance_reason TEXT;
-- /sort 重判重要度前的舊值（可還原：UPDATE items SET importance=importance_prev WHERE importance_prev IS NOT NULL）
ALTER TABLE items ADD COLUMN importance_prev TEXT;
