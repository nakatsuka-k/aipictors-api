-- 推し（コインでの応援）に添えるひとことメッセージ（lib/coin-support/message.ts）。
-- 推しの記録（coin_support_transfers）は変えず、メッセージだけ別の表に置く（コインの処理に触れないため）。
-- transfer_id = その推しの coin_support_transfers.id。フリーとプレミアムを一度に送ったときは先に通った 1 件にだけ付く
CREATE TABLE IF NOT EXISTS coin_support_messages (
  transfer_id INTEGER PRIMARY KEY,
  sender_user_id TEXT NOT NULL,
  recipient_user_id TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coin_support_messages_recipient ON coin_support_messages (recipient_user_id, created_at);
