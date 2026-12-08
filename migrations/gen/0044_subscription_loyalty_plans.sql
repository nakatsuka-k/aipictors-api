-- 継続特典をプランごとに: スタンダード以上・プレミアムの累計日数（active_days はライト以上＝有料の全日数）と、それぞれどの段までお知らせしたか
ALTER TABLE subscription_loyalty ADD COLUMN standard_days INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscription_loyalty ADD COLUMN premium_days INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscription_loyalty ADD COLUMN notified_standard INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscription_loyalty ADD COLUMN notified_premium INTEGER NOT NULL DEFAULT 0;
