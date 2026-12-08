-- 継続特典: どの段階（2・3・6・12 か月目）まで特典を付けてお知らせしたか。0 = まだ。リセットしても戻さない（同じ特典を 2 回付けない）
ALTER TABLE subscription_loyalty ADD COLUMN notified_months INTEGER NOT NULL DEFAULT 0;
