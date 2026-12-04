-- 生成履歴の一覧（/results: user_id = ? AND is_deleted = FALSE AND status NOT IN ('error', 'canceled')
-- ORDER BY request_time DESC ...）を、表示する行だけの索引で読む。消した履歴の多い人は
-- (user_id, request_time) の索引だと 40 件のために数千行読んでいた（1 日 約 8,500 万行）。
-- 部分索引は問い合わせと同じ式のときだけ使われるので、WHERE は listImageGenerationResultsForUser と同じ書き方にする。
CREATE INDEX IF NOT EXISTS idx_image_generation_results_user_listed
  ON image_generation_results (user_id, request_time)
  WHERE is_deleted = FALSE AND status NOT IN ('error', 'canceled');
