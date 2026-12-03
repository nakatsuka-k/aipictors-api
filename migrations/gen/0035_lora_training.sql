-- サイトで LoRA を学習する（src/lib/lora-training）。依頼は 1 日 4 回のまとめ学習（aipictors-cron の cron-lora-training が RunPod の Pod を作る）で順に学習する
CREATE TABLE IF NOT EXISTS lora_training_jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  -- QUEUED（待ち）→ TRAINING → DONE / FAILED、待ちのうちは CANCELED にできる
  status TEXT NOT NULL,
  -- CHARACTER / OUTFIT / STYLE
  kind TEXT NOT NULL,
  model_name TEXT NOT NULL,
  trigger_word TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  -- 学習画像の URL（公開の画像置き場）の JSON 配列
  image_urls TEXT NOT NULL,
  image_count INTEGER NOT NULL,
  -- 画像の判定（image-tagger）から決めた年齢区分。完成したモデルの rating になる
  rating TEXT NOT NULL DEFAULT 'G',
  moderation TEXT,
  base_model TEXT NOT NULL,
  coin_cost INTEGER NOT NULL,
  free_spent INTEGER NOT NULL DEFAULT 0,
  premium_spent INTEGER NOT NULL DEFAULT 0,
  refunded_at INTEGER,
  consent_at INTEGER NOT NULL,
  batch_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  phase TEXT,
  model_id TEXT,
  error TEXT,
  train_seconds INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_lora_training_jobs_status ON lora_training_jobs(status, created_at);
CREATE INDEX IF NOT EXISTS idx_lora_training_jobs_user ON lora_training_jobs(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_lora_training_jobs_batch ON lora_training_jobs(batch_id);

-- まとめ学習 1 回（Pod 1 台）
CREATE TABLE IF NOT EXISTS lora_training_batches (
  id TEXT PRIMARY KEY,
  -- STARTING（Pod を作った）→ RUNNING（Pod が依頼を取り始めた）→ DONE / ABORTED
  status TEXT NOT NULL,
  pod_id TEXT,
  gpu TEXT,
  cost_per_hour REAL,
  -- Pod が報告に使う使い捨ての合言葉の SHA-256
  token_hash TEXT NOT NULL,
  -- この時刻を過ぎたら新しい依頼を渡さない（UNIX 秒）
  deadline_at INTEGER NOT NULL,
  max_cost_usd REAL NOT NULL,
  job_count INTEGER NOT NULL DEFAULT 0,
  done_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  last_seen_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_lora_training_batches_status ON lora_training_batches(status, created_at);
