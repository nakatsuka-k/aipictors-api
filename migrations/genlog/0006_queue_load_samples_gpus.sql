-- 5 分ごとの待ちの記録に、そのとき動いていた生成機の台数を足す（cron-gpu-night が書く。分析ページの待ちのグラフに重ねる）。
-- 足す前の行は NULL（グラフでは線を切る）
ALTER TABLE queue_load_samples ADD COLUMN gpus INTEGER;
