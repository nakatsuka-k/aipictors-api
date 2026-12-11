-- ポイントの台帳: 同じ Stripe のイベントで 2 回付かないよう、stripe_event_id を一意にする（NULL は何件あってもよい）。
-- 重複する行が既にあると作れない（その場合は先に重複を調べる）。台帳の大きさを確かめてから本番に流す
CREATE UNIQUE INDEX IF NOT EXISTS idx_point_ledger_stripe_event_unique ON point_ledger (stripe_event_id) WHERE stripe_event_id IS NOT NULL;
