-- 保護した生成履歴だけの小さな表（生成画面を開くたびに取る保護の一覧・件数用）。
-- これがないと is_protected = 1 の行を探すのに、その人の履歴を全部（多い人は数万行）読んでいた。
-- image_generation_results は 6GB あり索引を足すと生成が止まるので、索引ではなくトリガーで同じ内容を保つ。
-- 既存の行は scripts/backfill-protected-generation-results.mjs で id の範囲ごとに入れる
CREATE TABLE IF NOT EXISTS protected_generation_results (
  result_id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_protected_generation_results_user_id ON protected_generation_results (user_id);
CREATE TRIGGER IF NOT EXISTS trg_protected_generation_results_insert AFTER INSERT ON image_generation_results WHEN new.is_protected = 1 BEGIN INSERT OR IGNORE INTO protected_generation_results (result_id, user_id) VALUES (new.id, new.user_id); END;
CREATE TRIGGER IF NOT EXISTS trg_protected_generation_results_protect AFTER UPDATE OF is_protected ON image_generation_results WHEN new.is_protected = 1 BEGIN INSERT OR IGNORE INTO protected_generation_results (result_id, user_id) VALUES (new.id, new.user_id); END;
CREATE TRIGGER IF NOT EXISTS trg_protected_generation_results_unprotect AFTER UPDATE OF is_protected ON image_generation_results WHEN new.is_protected <> 1 BEGIN DELETE FROM protected_generation_results WHERE result_id = new.id; END;
CREATE TRIGGER IF NOT EXISTS trg_protected_generation_results_delete AFTER DELETE ON image_generation_results WHEN old.is_protected = 1 BEGIN DELETE FROM protected_generation_results WHERE result_id = old.id; END;
