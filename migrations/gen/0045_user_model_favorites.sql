-- みんなのモデル: お気に入り（生成画面のモデルライブラリの星。公式モデルのお気に入りは user_settings 側にある）
-- 1 人 1 モデルにつき 1 行。モデルが消えたり非公開になっても行は残し、一覧を作るときに READY で公開のものだけを返す
CREATE TABLE IF NOT EXISTS user_model_favorites (
  user_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, model_id)
);
CREATE INDEX IF NOT EXISTS user_model_favorites_user_created ON user_model_favorites (user_id, created_at DESC);
