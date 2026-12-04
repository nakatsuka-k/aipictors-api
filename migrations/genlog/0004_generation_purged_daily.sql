-- 行ごと消した生成履歴（利用者が消したもの）の数を、利用者と生成日（日本時間）ごとに残す。
-- 実績の「生成した回数」（includeDeleted）は消した履歴も数えるので、行を消してもこの数を足して変わらないようにする
CREATE TABLE IF NOT EXISTS generation_purged_daily (
  user_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
) WITHOUT ROWID;
