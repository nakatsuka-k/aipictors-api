-- 継続特典（lib/loyalty.ts）: 有料プランを続けている日数。毎日 00:00 JST のジョブが 1 日 1 回だけ数える。
-- active_days: 有料プラン（お試し中を除く）だった日の数。30 日ごとに「◯か月目」が 1 つ進む
-- last_counted_day: 最後に数えた JST の日付（YYYY-MM-DD。同じ日に 2 回数えない）
-- last_seen_at: 最後に有料プランだった時刻。3 日以上切れたら（1 か月休止中を除く）active_days を 0 に戻す
-- frame_granted_at: 2 か月目のアイコン枠を付けた時刻（枠はリセットしても持ったまま）
CREATE TABLE IF NOT EXISTS subscription_loyalty (
  user_id TEXT PRIMARY KEY,
  active_days INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER,
  last_counted_day TEXT,
  last_seen_at INTEGER,
  frame_granted_at INTEGER,
  updated_at INTEGER NOT NULL
);
