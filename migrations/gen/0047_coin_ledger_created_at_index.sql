-- 管理画面のコイン履歴をユーザを絞らずに期間だけで引くとき用（coin_ledger は大きいので、本番に流す前に行数を確かめる）
CREATE INDEX IF NOT EXISTS idx_coin_ledger_created_at ON coin_ledger (created_at DESC, id DESC);
