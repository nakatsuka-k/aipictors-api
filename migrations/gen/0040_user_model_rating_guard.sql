-- みんなのモデル: 年齢区分の下限（自動の判定と通報で決まる。lib/user-models/rating-guard.ts）
-- min_rating: 登録者は編集でこれより下げられない。min_rating_reason: civitai / text / image / report: <件数> / admin
-- rating_checked_images: 自動の判定を済ませたサムネイル・作例（違っていれば 5 分ごとの確認がもう一度見る。NULL = まだ見ていない）
-- rating_check_result: 画像の判定の結果（JSON。管理画面と調査用）
ALTER TABLE user_models ADD COLUMN min_rating TEXT;
ALTER TABLE user_models ADD COLUMN min_rating_reason TEXT;
ALTER TABLE user_models ADD COLUMN rating_checked_images TEXT;
ALTER TABLE user_models ADD COLUMN rating_check_result TEXT;
