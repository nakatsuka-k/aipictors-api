-- 生成の構成の URL（/generation/recipe/:id）。生成設定と 3D スタジオのシーンを丸ごと保存し、誰でも同じ構成で開ける
CREATE TABLE IF NOT EXISTS generation_recipes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  source_nanoid TEXT,
  data TEXT NOT NULL,
  opens_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_generation_recipes_user ON generation_recipes(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_generation_recipes_source ON generation_recipes(user_id, source_nanoid);
