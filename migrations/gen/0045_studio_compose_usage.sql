-- 3Dスタジオの「AIで構図」（文章 → 3D シーンの設計図）を使った回数（日本時間の 1 日ごと）。1 日の上限とトークン数（費用）の確認に使う
CREATE TABLE IF NOT EXISTS studio_compose_usage (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);
