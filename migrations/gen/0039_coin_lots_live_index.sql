-- 残高の計算（user_id = ? AND coin_type = ? AND remaining > 0 の SUM）を残りのある行だけで済ませる部分索引。
-- 全 19.6 万行のうち残りのある行は 1.4 万行（2026-12-05）。remaining も入れて表を読まずに SUM できるようにする。
CREATE INDEX IF NOT EXISTS idx_coin_lots_user_type_live
  ON coin_lots (user_id, coin_type, remaining)
  WHERE remaining > 0;
