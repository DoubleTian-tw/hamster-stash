-- 消化方式：快讀（看摘要就夠）／深讀（要找時間看原文或動手做）。既有項目為 NULL，由 /backfill_depth 補標；NULL 視同快讀。
ALTER TABLE items ADD COLUMN depth TEXT;
-- 深讀「進行中」的挑選時間（NULL＝沒在進行中）；最多同時 2 則
ALTER TABLE items ADD COLUMN in_progress_at TEXT;
-- events 新增 type：picked／depth_changed；source 新增 deep（status／type／source 皆為自由文字，無需改 schema）
