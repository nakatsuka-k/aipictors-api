-- 著作権の申請窓口（権利侵害の申し立て notice と、異議申し立て counter）
-- 受付番号 case_no（CR-…／CN-…）を申立人に返す。本人確認は、申立人が自分の Civitai などのページに受付番号を書いてもらう方式
CREATE TABLE IF NOT EXISTS copyright_claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_no TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,                       -- notice / counter
  status TEXT NOT NULL,                     -- received / verifying / needs_staff / actioned / rejected / closed / counter_waiting / restored
  parent_case_no TEXT,                      -- counter のとき、元の notice の受付番号
  claimant_name TEXT NOT NULL,
  claimant_email TEXT NOT NULL,
  claimant_role TEXT,                       -- owner（権利者本人）/ agent（代理人）/ uploader（異議申し立ての投稿者）
  rights_holder_name TEXT,
  work_description TEXT,
  proof_urls TEXT NOT NULL DEFAULT '[]',
  target_urls TEXT NOT NULL DEFAULT '[]',
  target_model_ids TEXT NOT NULL DEFAULT '[]',
  description TEXT NOT NULL DEFAULT '',
  signature TEXT NOT NULL,
  statements TEXT NOT NULL DEFAULT '[]',
  locale TEXT,
  user_id TEXT,                             -- counter のとき、ログイン中の投稿者
  ip_hash TEXT,
  verification TEXT NOT NULL DEFAULT 'pending',  -- pending / verified / failed / manual / na
  verification_note TEXT,
  action_taken TEXT,
  staff_note TEXT,
  legal_action_at INTEGER,
  deadline_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER
);
CREATE INDEX IF NOT EXISTS copyright_claims_status_idx ON copyright_claims (status, created_at DESC);
CREATE INDEX IF NOT EXISTS copyright_claims_ip_idx ON copyright_claims (ip_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS copyright_claims_email_idx ON copyright_claims (claimant_email, created_at DESC);
CREATE INDEX IF NOT EXISTS copyright_claims_parent_idx ON copyright_claims (parent_case_no);
CREATE TABLE IF NOT EXISTS copyright_claim_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_no TEXT NOT NULL,
  actor TEXT NOT NULL,                      -- system / staff:<id> / claimant
  event TEXT NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS copyright_claim_events_case_idx ON copyright_claim_events (case_no, id);
