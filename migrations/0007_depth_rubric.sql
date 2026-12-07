-- 消化方式判斷準則版本：記錄該項目的 depth 是用第幾版準則判的（NULL＝舊準則或尚未判斷）。
-- /sort all 只重判版本低於目前準則的項目，因此可分批執行、中斷後續跑。
-- events 新增 type：edited（單篇編輯重要度／分類）；無需改 schema
ALTER TABLE items ADD COLUMN depth_rubric INTEGER;
