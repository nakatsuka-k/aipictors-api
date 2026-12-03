-- 学習で作った LoRA の公開範囲。1 = 非公開（本人だけが生成に使える）。既存の行はすべて公開（0）のまま。
-- 非公開 → 公開は一方通行（lib/user-models/manage.ts の publishUserModel。公開 → 非公開は API が拒否する）
ALTER TABLE user_models ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0;
ALTER TABLE lora_training_jobs ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0;
