-- aipictors-core: plan_tenure にプラン別の累計日数（standard-tenure・premium-tenure の実績が読む）
ALTER TABLE plan_tenure ADD COLUMN standard_days INTEGER NOT NULL DEFAULT 0;
ALTER TABLE plan_tenure ADD COLUMN premium_days INTEGER NOT NULL DEFAULT 0;
