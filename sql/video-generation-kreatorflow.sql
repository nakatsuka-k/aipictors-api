-- 動画生成を外部 API（KreatorFlow）で作るための列と表（GENLOG = aipictors-genlog）。本番に手で当てる:
--   npx wrangler d1 execute aipictors-genlog --remote --file sql/video-generation-kreatorflow.sql
-- video-generation-tasks.sql のあとに流す。ALTER は 1 回だけ（2 回目は duplicate column で失敗するので流さない）。
ALTER TABLE video_generation_tasks ADD COLUMN engine TEXT NOT NULL DEFAULT 'wan';
ALTER TABLE video_generation_tasks ADD COLUMN aspect TEXT;
ALTER TABLE video_generation_tasks ADD COLUMN free_slot INTEGER NOT NULL DEFAULT 0;
ALTER TABLE video_generation_tasks ADD COLUMN provider_job_id TEXT;
ALTER TABLE video_generation_tasks ADD COLUMN provider_key_index INTEGER;
ALTER TABLE video_generation_tasks ADD COLUMN provider_cost REAL;
ALTER TABLE video_generation_tasks ADD COLUMN provider_error TEXT;
-- 内容の確認: NULL = まだ（画像から）、'ok' = 送ってよい、'rejected:<理由>' / 'unreadable' = 断った
ALTER TABLE video_generation_tasks ADD COLUMN moderation TEXT;
CREATE INDEX IF NOT EXISTS idx_vgt_engine_status_id ON video_generation_tasks(engine, status, id);
-- 外部 API の内容の審査で断られた記録（続く人は一定期間作れない）
CREATE TABLE IF NOT EXISTS video_generation_strikes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  task_nanoid TEXT,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now'))
);
CREATE INDEX IF NOT EXISTS idx_vgs_user_created ON video_generation_strikes(user_id, created_at);
