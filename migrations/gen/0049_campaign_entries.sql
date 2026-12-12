-- 期間限定の企画のコイン（lib/limited-events.ts）。2026-12 の「2026年振り返りキャンペーン」から
-- 参加賞を付けた記録。主キーで 1 つの企画に 1 人 1 回に絞る
CREATE TABLE IF NOT EXISTS campaign_entries (
  campaign_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  work_id INTEGER NOT NULL,
  coins INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (campaign_id, user_id)
);
-- 付けなかった投稿の記録（同じ投稿を何度も見ないため。reason: duplicate_image / shared_ip / excluded_user）
CREATE TABLE IF NOT EXISTS campaign_skips (
  campaign_id TEXT NOT NULL,
  work_id INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (campaign_id, work_id)
);
-- 抽選の当選者（主キーで 1 人 1 回。抽選をやり直しても二重に付かない）
CREATE TABLE IF NOT EXISTS campaign_winners (
  campaign_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  work_id INTEGER NOT NULL,
  coins INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (campaign_id, user_id)
);
