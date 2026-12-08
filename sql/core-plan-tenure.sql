-- aipictors-core（SYSTEM_CORE）: 継続の日数の写し（aipictors-api lib/loyalty-tenure.ts が書く。aipictors-system の実績が読む）
CREATE TABLE IF NOT EXISTS plan_tenure (
  user_id INTEGER PRIMARY KEY,
  best_days INTEGER NOT NULL DEFAULT 0,
  current_days INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
