-- 毎日の投稿ボーナス（lib/daily-post-bonus.ts）
-- 1 日（JST）に 1 人 1 行 = その日の分を付けた記録（主キーで 1 日 1 回に絞る）。streak はその日までの連続日数
CREATE TABLE IF NOT EXISTS daily_post_bonus_days (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  work_id INTEGER NOT NULL,
  coins INTEGER NOT NULL,
  streak INTEGER NOT NULL,
  streak_bonus_coins INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, day)
);
CREATE INDEX IF NOT EXISTS idx_daily_post_bonus_days_day ON daily_post_bonus_days (day);
-- 付けなかった投稿の記録（運営があとで見る）。reason: duplicate_image / shared_ip
CREATE TABLE IF NOT EXISTS daily_post_bonus_skips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  work_id INTEGER NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_daily_post_bonus_skips_day ON daily_post_bonus_skips (day);
-- 定期処理がどの投稿の時刻まで見たか（key = 'watermark'、value = works.time の文字列）
CREATE TABLE IF NOT EXISTS daily_post_bonus_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
