-- マーケット（market.aipictors.com）: プレミアムコインで作品（画像集・マンガなど）を売り買いする。
-- 売上の有料分は、全年齢（G / R15）は Stripe のクリエイター報酬（creator_earnings、kind MARKET）、
-- R18 / R18G は Stripe を通さない手動の銀行振込の台帳（manual_earnings）に記録する。それ以外（おまけ分・報酬に不参加）はコイン

-- 出品者（マーケットの規約に同意した人）
CREATE TABLE market_sellers (
  user_id TEXT NOT NULL PRIMARY KEY,
  -- ACTIVE / SUSPENDED（運営が止めた）
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  terms_version TEXT NOT NULL,
  agreed_at INTEGER NOT NULL,
  -- 18 歳以上であることの申告（R18 を出品・換金するのに要る）
  adult_declared_at INTEGER,
  bio TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 商品
CREATE TABLE market_products (
  id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  -- ILLUSTRATION / MANGA / PHOTO / VIDEO / WALLPAPER / OTHER
  category TEXT NOT NULL DEFAULT 'ILLUSTRATION',
  -- G / R15 / R18 / R18G
  rating TEXT NOT NULL DEFAULT 'G',
  price_coins INTEGER NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  -- 表紙とサンプル（公開の画像。サイトの画像の置き場）
  cover_url TEXT,
  sample_urls TEXT NOT NULL DEFAULT '[]',
  file_count INTEGER NOT NULL DEFAULT 0,
  file_bytes INTEGER NOT NULL DEFAULT 0,
  -- DRAFT（下書き）/ ACTIVE（販売中）/ HIDDEN（販売停止）/ DELETED / BANNED（運営が止めた）
  status TEXT NOT NULL DEFAULT 'DRAFT',
  sales_count INTEGER NOT NULL DEFAULT 0,
  report_count INTEGER NOT NULL DEFAULT 0,
  published_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_market_products_status_published ON market_products(status, published_at);
CREATE INDEX idx_market_products_status_sales ON market_products(status, sales_count);
CREATE INDEX idx_market_products_user ON market_products(user_id, status);

CREATE TABLE market_product_tags (
  product_id INTEGER NOT NULL,
  tag TEXT NOT NULL,
  PRIMARY KEY (product_id, tag)
);
CREATE INDEX idx_market_product_tags_tag ON market_product_tags(tag);

-- 購入者だけが受け取れるファイル（非公開の R2 aipictors-market）
CREATE TABLE market_product_files (
  id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_market_product_files_product ON market_product_files(product_id, sort);

-- 購入（1 人 1 商品 1 回）
CREATE TABLE market_purchases (
  id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL,
  buyer_user_id TEXT NOT NULL,
  seller_user_id TEXT NOT NULL,
  client_key TEXT NOT NULL,
  rating TEXT NOT NULL,
  price_coins INTEGER NOT NULL,
  premium_spent INTEGER NOT NULL,
  -- 使ったプレミアムコインのうち有料（おまけでない）分
  paid_coins INTEGER NOT NULL,
  fee_coins INTEGER NOT NULL DEFAULT 0,
  -- 報酬にしたコイン数・額と行き先（STRIPE = creator_earnings、MANUAL = manual_earnings、COIN = 全部コイン）
  earned_coins INTEGER NOT NULL DEFAULT 0,
  earned_milliyen INTEGER NOT NULL DEFAULT 0,
  payout_channel TEXT NOT NULL DEFAULT 'COIN',
  settle_premium_coins INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_market_purchases_buyer_product ON market_purchases(buyer_user_id, product_id);
CREATE UNIQUE INDEX idx_market_purchases_client_key ON market_purchases(buyer_user_id, client_key);
CREATE INDEX idx_market_purchases_seller ON market_purchases(seller_user_id, created_at);
CREATE INDEX idx_market_purchases_product ON market_purchases(product_id);

-- R18 / R18G の売上の報酬（Stripe を通さない、運営の手動の銀行振込）。
-- HELD（保留中・保留明け）→ REQUESTED（振込の申請に入れた）→ PAID、REVERSED（取り消し）。CLAWBACK はマイナスの行
CREATE TABLE manual_earnings (
  id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'MARKET',
  source TEXT,
  sender_user_id TEXT,
  product_id INTEGER,
  coins INTEGER NOT NULL,
  rate_milliyen INTEGER NOT NULL,
  amount_milliyen INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'HELD',
  available_at INTEGER NOT NULL,
  request_id INTEGER,
  reversed_reason TEXT,
  reversed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_manual_earnings_user_status ON manual_earnings(user_id, status, available_at);
CREATE INDEX idx_manual_earnings_sender ON manual_earnings(sender_user_id, created_at);
CREATE INDEX idx_manual_earnings_request ON manual_earnings(request_id);

-- 手動の振込の申請。口座などは AES-GCM で暗号化して保存（鍵は wrangler の secret MARKET_BANK_KEY）
-- REQUESTED → PAID / REJECTED（REJECTED のときは報酬を HELD に戻す）
CREATE TABLE manual_payout_requests (
  id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'REQUESTED',
  -- INDIVIDUAL（源泉徴収する）/ CORPORATION
  tax_kind TEXT NOT NULL,
  gross_yen INTEGER NOT NULL,
  withholding_yen INTEGER NOT NULL,
  fee_yen INTEGER NOT NULL,
  net_yen INTEGER NOT NULL,
  earnings_count INTEGER NOT NULL,
  bank_encrypted TEXT NOT NULL,
  note TEXT,
  handled_by_user_id TEXT,
  paid_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_manual_payout_requests_user ON manual_payout_requests(user_id, created_at);
CREATE INDEX idx_manual_payout_requests_status ON manual_payout_requests(status, created_at)
;
-- 申請中の振込は 1 人 1 件まで
CREATE UNIQUE INDEX idx_manual_payout_requests_open ON manual_payout_requests(user_id) WHERE status = 'REQUESTED'
;
-- 通報（1 人 1 商品 1 回）
CREATE TABLE market_reports (
  product_id INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  reason TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (product_id, user_id)
)
