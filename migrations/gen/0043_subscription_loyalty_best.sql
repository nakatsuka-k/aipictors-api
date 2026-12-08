-- 継続特典: 過去を含めて一番長く続いた日数（継続の実績バッジに使う。aipictors-core の plan_tenure にも写す）
ALTER TABLE subscription_loyalty ADD COLUMN best_days INTEGER NOT NULL DEFAULT 0;
