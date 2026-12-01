-- プランの決済画面（Stripe Checkout）を作った記録と、途中でやめた人への「お手続きの続き」（src/lib/checkout-recovery.ts）
-- kind: subscription（自動更新）/ trial（ライトの無料お試し）/ prepaid_pass（自動更新なしのパス）
-- status: open（作った）/ complete（checkout.session.completed）/ expired（checkout.session.expired）。premium-coins の webhook で更新する
-- prompt_*: 「お手続きの続き」を出した・閉じた・押した時刻。prompt_choice は押した選択肢（same / prepaid）
-- recovered_session_id: 押したあとに完了した決済（同じ人の次の complete）
CREATE TABLE IF NOT EXISTS checkout_sessions (
  session_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  pass_type TEXT NOT NULL,
  interval TEXT NOT NULL,
  locale TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  expired_at INTEGER,
  prompt_shown_at INTEGER,
  prompt_dismissed_at INTEGER,
  prompt_resumed_at INTEGER,
  prompt_choice TEXT,
  recovered_session_id TEXT,
  recovered_at INTEGER,
  PRIMARY KEY (session_id)
);
CREATE INDEX IF NOT EXISTS checkout_sessions__idx_user_created ON checkout_sessions (user_id, created_at);
CREATE INDEX IF NOT EXISTS checkout_sessions__idx_created_at ON checkout_sessions (created_at);
