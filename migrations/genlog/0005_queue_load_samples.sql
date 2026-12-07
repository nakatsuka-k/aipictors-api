-- 生成の待ちの件数を 5 分ごとに残す（aipictors-cron の cron-gpu-night が書く、分析ページの「生成のリクエスト」のグラフで読む）。
-- 消した生成は 2 日で行ごと消えるので、過去の待ちは後から数え直せない。1 日 288 行
CREATE TABLE IF NOT EXISTS queue_load_samples (
  at INTEGER PRIMARY KEY, -- UNIX 秒（5 分の区切り）
  waiting INTEGER NOT NULL, -- status = 'wait' の件数（30 分より古い待ちは除く）
  paid_waiting INTEGER NOT NULL, -- そのうち有料（priority >= 1）
  oldest_sec INTEGER NOT NULL, -- いちばん古い待ちの秒数
  paid_oldest_sec INTEGER NOT NULL
);
