-- 生成履歴から投稿した作品に構成の URL を付ける（作品ページの「この構成で生成」）
ALTER TABLE generation_recipes ADD COLUMN work_id TEXT;
CREATE INDEX IF NOT EXISTS idx_generation_recipes_work ON generation_recipes(work_id, created_at);
