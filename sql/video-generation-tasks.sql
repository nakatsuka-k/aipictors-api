-- 動画生成の依頼（GENLOG = aipictors-genlog 用）。親が本番に手で当てる:
--   npx wrangler d1 execute aipictors-genlog --remote --file sql/video-generation-tasks.sql
-- 新しい表と索引だけを作る（既存の巨大な表には触らない）。何度流しても同じ（IF NOT EXISTS）。
-- schemaStatements（src/lib/db.ts）には入れない。
CREATE TABLE IF NOT EXISTS video_generation_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nanoid TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  quality TEXT NOT NULL,
  duration_sec INTEGER NOT NULL,
  width INTEGER NOT NULL, height INTEGER NOT NULL,
  prompt TEXT NOT NULL DEFAULT '', negative_prompt TEXT NOT NULL DEFAULT '',
  seed INTEGER,
  start_image_url TEXT,
  status TEXT NOT NULL DEFAULT 'wait',
  requester TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  cost_coins INTEGER NOT NULL DEFAULT 0,
  coin_consumed INTEGER NOT NULL DEFAULT 0,
  gpu_seconds REAL,
  result_url TEXT, thumb_url TEXT,
  error TEXT,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now')),
  started_at TEXT, finished_at TEXT,
  free_spent INTEGER NOT NULL DEFAULT 0,
  premium_spent INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_vgt_status_id ON video_generation_tasks(status, id);
CREATE INDEX IF NOT EXISTS idx_vgt_user_id ON video_generation_tasks(user_id, id);
