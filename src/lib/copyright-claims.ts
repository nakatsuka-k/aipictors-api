// 著作権の申請窓口（権利侵害の申し立て notice・異議申し立て counter）
// - 受付番号 case_no を返し、申立人に受付メール（Resend）を送る。ログインなしで送れる（異議申し立てはログイン必須）
// - 本人確認: 申立人が自分の Civitai のモデルページ・プロフィールに受付番号を書く。みんなのモデルで、Civitai の作者名が
//   取り込み元の作者（source_creator）と同じで、受付番号が見つかったときだけ、自動でモデルを公開停止（DISABLED。復元できる）にする
// - 自動で確かめられないもの（投稿作品・代理人・確認が取れないもの）は needs_staff にして運営の確認待ちにする
import { UserModelError } from "./user-models/common"
import type { Db } from "./user-models/common"

export const COPYRIGHT_STATEMENTS = ["good_faith", "accurate", "authorized"] as const
const NOTICE_STATUSES = ["received", "verifying", "needs_staff", "actioned", "rejected", "closed", "counter_filed"] as const
const COUNTER_STATUSES = ["counter_waiting", "restored", "rejected", "closed"] as const
export const COPYRIGHT_STATUSES = [...new Set([...NOTICE_STATUSES, ...COUNTER_STATUSES])] as string[]

// 本人確認の文字が見つからないまま待つ日数（過ぎたら運営の確認待ちにする）
export const VERIFY_WAIT_SECONDS = 3 * 86400
// 異議申し立てから復元までの営業日（土日を除く）
export const COUNTER_BUSINESS_DAYS = 15
const RATE_PER_IP_HOUR = 3
const RATE_PER_IP_DAY = 10
const RATE_PER_EMAIL_DAY = 5
const RATE_ALL_DAY = 300

const bad = (code: string, message: string, status: 400 | 403 | 404 | 409 | 429 = 400) =>
  new UserModelError(status as 400, code, message)

export type CopyrightDeps = {
  db: Db
  now: number
  fetch: typeof fetch
  activity?: D1Database | null
  mail?: ((to: string, subject: string, text: string) => Promise<boolean>) | null
  civitaiToken?: string | null
}

type ClaimRow = {
  id: number
  case_no: string
  kind: string
  status: string
  parent_case_no: string | null
  claimant_name: string
  claimant_email: string
  claimant_role: string | null
  rights_holder_name: string | null
  work_description: string | null
  proof_urls: string
  target_urls: string
  target_model_ids: string
  description: string
  signature: string
  statements: string
  locale: string | null
  user_id: string | null
  ip_hash: string | null
  verification: string
  verification_note: string | null
  action_taken: string | null
  staff_note: string | null
  legal_action_at: number | null
  deadline_at: number | null
  created_at: number
  updated_at: number
  closed_at: number | null
}

const parseArray = (value: string | null | undefined): string[] => {
  try {
    const parsed = JSON.parse(value ?? "[]")
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : []
  } catch {
    return []
  }
}

export const toClaim = (row: ClaimRow) => ({
  caseNo: row.case_no,
  kind: row.kind,
  status: row.status,
  parentCaseNo: row.parent_case_no,
  claimantName: row.claimant_name,
  claimantEmail: row.claimant_email,
  claimantRole: row.claimant_role,
  rightsHolderName: row.rights_holder_name,
  workDescription: row.work_description,
  proofUrls: parseArray(row.proof_urls),
  targetUrls: parseArray(row.target_urls),
  targetModelIds: parseArray(row.target_model_ids),
  description: row.description,
  signature: row.signature,
  locale: row.locale,
  userId: row.user_id,
  verification: row.verification,
  verificationNote: row.verification_note,
  actionTaken: row.action_taken,
  staffNote: row.staff_note,
  legalActionAt: row.legal_action_at,
  deadlineAt: row.deadline_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  closedAt: row.closed_at,
})

// ---- 入力 ----

const text = (value: unknown, field: string, max: number, required = false) => {
  const v = typeof value === "string" ? value.trim() : ""
  if (required && !v) throw bad("INVALID_INPUT", `${field} を入力してください`)
  if (v.length > max) throw bad("INVALID_INPUT", `${field} は ${max} 文字以内にしてください`)
  return v
}

const urlList = (value: unknown, field: string, max: number, required: boolean) => {
  const list = (Array.isArray(value) ? value : typeof value === "string" ? value.split(/\s*\n\s*/) : [])
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .filter(Boolean)
  if (required && list.length === 0) throw bad("INVALID_INPUT", `${field} を入力してください`)
  if (list.length > max) throw bad("INVALID_INPUT", `${field} は ${max} 件までです`)
  for (const item of list) {
    let url: URL
    try {
      url = new URL(item)
    } catch {
      throw bad("INVALID_INPUT", `${field} に URL でないものがあります`)
    }
    if (!/^https?:$/.test(url.protocol) || item.length > 1000) throw bad("INVALID_INPUT", `${field} は http(s) の URL で入力してください`)
  }
  return [...new Set(list)]
}

const isAipictorsUrl = (value: string) => {
  try {
    const host = new URL(value).hostname.toLowerCase()
    return host === "aipictors.com" || host.endsWith(".aipictors.com")
  } catch {
    return false
  }
}

/** Aipictors のモデルページの URL から、みんなのモデルの id を取り出す */
export const modelIdsFromUrls = (urls: string[]) => {
  const ids = new Set<string>()
  for (const raw of urls) {
    try {
      const url = new URL(raw)
      const m = /\/models\/u\/([A-Za-z0-9_-]{1,64})\/?$/.exec(url.pathname)
      if (m) ids.add(m[1])
    } catch {
      // 無視
    }
  }
  return [...ids]
}

const randomCode = (length: number) => {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
  const bytes = crypto.getRandomValues(new Uint8Array(length))
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("")
}

const jstDate = (nowSec: number) => new Date((nowSec + 9 * 3600) * 1000).toISOString().slice(0, 10).replaceAll("-", "")
const jstWall = (nowSec: number) => new Date((nowSec + 9 * 3600) * 1000).toISOString().replace("T", " ").slice(0, 19)
const dateLabel = (nowSec: number) => jstWall(nowSec).slice(0, 10)

/** 土日を除いて n 営業日あと（日本時間。祝日は数えない＝その分だけ多めに待つことになる） */
export const addBusinessDays = (nowSec: number, days: number) => {
  let t = nowSec
  let left = days
  while (left > 0) {
    t += 86400
    const day = new Date((t + 9 * 3600) * 1000).getUTCDay()
    if (day !== 0 && day !== 6) left -= 1
  }
  return t
}

const sha256Hex = async (value: string) => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`copyright:${value}`))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 24)
}

const logEvent = (db: Db, caseNo: string, actor: string, event: string, detail: string | null, now: number) =>
  db.execute("INSERT INTO copyright_claim_events(case_no, actor, event, detail, created_at) VALUES ($1, $2, $3, $4, $5)", [
    caseNo,
    actor,
    event,
    detail,
    now,
  ])

const SITE = "https://www.aipictors.com"

// ---- 受付 ----

const checkRate = async (deps: CopyrightDeps, ipHash: string | null, email: string) => {
  const { db, now } = deps
  const count = async (where: string, params: unknown[]) =>
    Number((await db.queryOne<{ n: number | string }>(`SELECT COUNT(*) AS n FROM copyright_claims WHERE ${where}`, params))?.n ?? 0)
  if (ipHash) {
    if ((await count("ip_hash = $1 AND created_at > $2", [ipHash, now - 3600])) >= RATE_PER_IP_HOUR) {
      throw bad("RATE_LIMITED", "短い時間に送信が続いたため受け付けられません。しばらくたってからもう一度お試しください", 429)
    }
    if ((await count("ip_hash = $1 AND created_at > $2", [ipHash, now - 86400])) >= RATE_PER_IP_DAY) {
      throw bad("RATE_LIMITED", "1 日に送れる件数を超えました。明日もう一度お試しください", 429)
    }
  }
  if ((await count("claimant_email = $1 AND created_at > $2", [email, now - 86400])) >= RATE_PER_EMAIL_DAY) {
    throw bad("RATE_LIMITED", "同じメールアドレスから 1 日に送れる件数を超えました。明日もう一度お試しください", 429)
  }
  if ((await count("created_at > $1", [now - 86400])) >= RATE_ALL_DAY) {
    throw bad("RATE_LIMITED", "現在、受け付けが混み合っています。しばらくたってからもう一度お試しください", 429)
  }
}

const newCaseNo = async (db: Db, prefix: "CR" | "CN", now: number) => {
  for (let i = 0; i < 5; i += 1) {
    const caseNo = `${prefix}-${jstDate(now)}-${randomCode(6)}`
    const exists = await db.queryOne("SELECT 1 AS x FROM copyright_claims WHERE case_no = $1", [caseNo])
    if (!exists) return caseNo
  }
  throw bad("INTERNAL", "受付番号を作れませんでした。もう一度お試しください")
}

const parseStatements = (input: Record<string, unknown>) => {
  const given = Array.isArray(input.statements) ? input.statements : []
  for (const key of COPYRIGHT_STATEMENTS) {
    if (!given.includes(key)) throw bad("STATEMENTS_REQUIRED", "宣誓の項目すべてにチェックを入れてください")
  }
  return [...COPYRIGHT_STATEMENTS] as string[]
}

const validEmail = (value: string) => /^[^\s@]{1,64}@[^\s@]{1,200}\.[^\s@]{2,}$/.test(value) && value.length <= 254

/** 権利侵害の申し立て（ログイン不要）。ハニーポット（website）が入っていたら保存せずに成功の形で返す */
export const createCopyrightNotice = async (deps: CopyrightDeps, input: Record<string, unknown>, meta: { ip?: string | null }) => {
  const { db, now } = deps
  if (typeof input.website === "string" && input.website.trim() !== "") return { caseNo: "CR-00000000-XXXXXX", accepted: true }
  const name = text(input.name, "お名前（権利者または代理人）", 100, true)
  const email = text(input.email, "メールアドレス", 254, true).toLowerCase()
  if (!validEmail(email)) throw bad("INVALID_INPUT", "メールアドレスの形式が正しくありません")
  const role = input.role === "agent" ? "agent" : input.role === "owner" ? "owner" : null
  if (!role) throw bad("INVALID_INPUT", "権利者本人か代理人かを選んでください")
  const rightsHolder = text(input.rightsHolderName, "権利者の名前", 200, role === "agent")
  const workDescription = text(input.workDescription, "侵害されたと考える著作物", 2000, true)
  const proofUrls = urlList(input.proofUrls, "権利者であることが分かる URL", 5, false)
  const targetUrls = urlList(input.targetUrls, "対象の Aipictors の URL", 20, true)
  if (targetUrls.some((u) => !isAipictorsUrl(u))) throw bad("INVALID_INPUT", "対象の URL は Aipictors（aipictors.com）のものを入力してください")
  const description = text(input.description, "説明", 3000, true)
  const signature = text(input.signature, "電子署名（氏名）", 100, true)
  const statements = parseStatements(input)
  const locale = text(input.locale, "locale", 20) || null
  const ipHash = meta.ip ? await sha256Hex(meta.ip) : null
  await checkRate(deps, ipHash, email)
  const caseNo = await newCaseNo(db, "CR", now)
  const modelIds = modelIdsFromUrls(targetUrls)
  await db.execute(
    `INSERT INTO copyright_claims(case_no, kind, status, claimant_name, claimant_email, claimant_role, rights_holder_name, work_description,
        proof_urls, target_urls, target_model_ids, description, signature, statements, locale, ip_hash, verification, created_at, updated_at)
      VALUES ($1, 'notice', 'received', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'pending', $15, $15)`,
    [
      caseNo, name, email, role, rightsHolder || null, workDescription,
      JSON.stringify(proofUrls), JSON.stringify(targetUrls), JSON.stringify(modelIds), description, signature,
      JSON.stringify(statements), locale, ipHash, now,
    ],
  )
  await logEvent(db, caseNo, "claimant", "received", null, now)
  const ja = !locale || locale.startsWith("ja")
  await deps.mail?.(email, ja ? `【Aipictors】著作権の申請を受け付けました（${caseNo}）` : `[Aipictors] We received your copyright notice (${caseNo})`, receiptMail(caseNo, ja, role)).catch(() => false)
  return { caseNo, accepted: true }
}

const receiptMail = (caseNo: string, ja: boolean, role: string) =>
  ja
    ? `Aipictors 運営です。権利侵害の申し立てを受け付けました。

受付番号: ${caseNo}

【本人確認について】
権利者ご本人の申請で、対象がみんなのモデル（Civitai から取り込まれたもの）の場合は、次のどちらかをお願いします。
・Civitai のご自身のモデルページの説明欄に、受付番号「${caseNo}」を書いてください（確認後は消して構いません。プロフィールの文章は自動で読み取れないことがあり、その場合は運営の確認になります）。
・申請フォームに入力した「権利者であることが分かる URL」のページに書いてください。
確認できた時点で、自動で対象のモデルを公開停止にします（削除ではなく、復元できる停止です）。受付番号の確認は、申請から3日間くり返し行います。
${role === "agent" ? "代理人の方の申請は、運営が内容を確認します。\n" : ""}自動で確認できない場合は、運営が内容を確認します。確認のため、このメールアドレスにご連絡することがあります。

著作権ポリシー: ${SITE}/copyright
このメールは送信専用です。

Aipictors運営`
    : `This is the Aipictors team. We received your copyright notice.

Case number: ${caseNo}

[Verifying that you are the rights holder]
If you are the rights holder and the target is a community model imported from Civitai, please do one of the following:
- Write the case number "${caseNo}" in the description of one of your own models on Civitai (you can remove it afterwards; profile text may not be readable automatically, in which case our staff review it).
- Or write it on the page you gave in the "URL showing you are the rights holder" field.
When we confirm it, we automatically make the model unavailable (a reversible suspension, not a deletion). We keep checking for the case number for 3 days after you submit.
${role === "agent" ? "Notices from agents are reviewed by our staff.\n" : ""}If we cannot confirm automatically, our staff will review your notice. We may contact you at this email address.

Copyright policy: ${SITE}/en/copyright
This message is send-only.

Aipictors Team`

// ---- 異議申し立て ----

export const createCopyrightCounter = async (deps: CopyrightDeps, input: Record<string, unknown>, meta: { ip?: string | null; userId?: string | null }) => {
  const { db, now } = deps
  const userId = meta.userId?.trim()
  if (!userId) throw bad("LOGIN_REQUIRED", "異議申し立てにはログインが必要です", 403)
  const parentCaseNo = text(input.caseNo, "受付番号", 40, true).toUpperCase()
  const name = text(input.name, "お名前", 100, true)
  const email = text(input.email, "メールアドレス", 254, true).toLowerCase()
  if (!validEmail(email)) throw bad("INVALID_INPUT", "メールアドレスの形式が正しくありません")
  const statement = text(input.description, "削除・停止が誤りだと考える理由", 3000, true)
  const basis = text(input.workDescription, "ご自身の権利・許諾の根拠", 2000, true)
  const proofUrls = urlList(input.proofUrls, "根拠の URL", 5, false)
  const signature = text(input.signature, "電子署名（氏名）", 100, true)
  const statements = Array.isArray(input.statements) ? input.statements : []
  if (!statements.includes("good_faith") || !statements.includes("accurate") || !statements.includes("consent")) {
    throw bad("STATEMENTS_REQUIRED", "宣誓の項目すべてにチェックを入れてください")
  }
  const locale = text(input.locale, "locale", 20) || null
  const parent = await db.queryOne<ClaimRow>("SELECT * FROM copyright_claims WHERE case_no = $1 AND kind = 'notice'", [parentCaseNo])
  if (!parent) throw bad("NOT_FOUND", "その受付番号の申請が見つかりません", 404)
  const modelIds = parseArray(parent.target_model_ids)
  if (modelIds.length === 0) throw bad("NOT_APPLICABLE", "この申請は運営が直接対応しています。お問い合わせからご連絡ください", 409)
  const owned = await db.query<{ id: string }>(
    `SELECT id FROM user_models WHERE user_id = $1 AND id IN (SELECT value FROM json_each($2))`,
    [userId, JSON.stringify(modelIds)],
  )
  if (owned.length === 0) throw bad("NOT_YOURS", "この申請の対象に、ログイン中のアカウントのモデルが含まれていません", 403)
  const open = await db.queryOne("SELECT 1 AS x FROM copyright_claims WHERE parent_case_no = $1 AND kind = 'counter' AND status = 'counter_waiting'", [parentCaseNo])
  if (open) throw bad("DUPLICATE", "この申請への異議申し立ては、すでに受け付けています", 409)
  if (!["actioned", "needs_staff", "verifying", "received"].includes(parent.status)) {
    throw bad("NOT_APPLICABLE", "この申請は、いま異議申し立てを受け付けられる状態ではありません。お問い合わせからご連絡ください", 409)
  }
  const ipHash = meta.ip ? await sha256Hex(meta.ip) : null
  await checkRate(deps, ipHash, email)
  const caseNo = await newCaseNo(db, "CN", now)
  const deadline = addBusinessDays(now, COUNTER_BUSINESS_DAYS)
  await db.execute(
    `INSERT INTO copyright_claims(case_no, kind, status, parent_case_no, claimant_name, claimant_email, claimant_role, work_description,
        proof_urls, target_urls, target_model_ids, description, signature, statements, locale, user_id, ip_hash, verification, deadline_at, created_at, updated_at)
      VALUES ($1, 'counter', 'counter_waiting', $2, $3, $4, 'uploader', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'na', $15, $16, $16)`,
    [
      caseNo, parentCaseNo, name, email, basis, JSON.stringify(proofUrls), parent.target_urls, JSON.stringify(owned.map((o) => o.id)),
      statement, signature, JSON.stringify(["good_faith", "accurate", "consent"]), locale, userId, ipHash, deadline, now,
    ],
  )
  await db.execute("UPDATE copyright_claims SET status = 'counter_filed', updated_at = $2 WHERE case_no = $1", [parentCaseNo, now])
  await logEvent(db, caseNo, "claimant", "counter_received", `parent=${parentCaseNo} deadline=${deadline}`, now)
  await logEvent(db, parentCaseNo, "system", "counter_filed", caseNo, now)
  const ja = !locale || locale.startsWith("ja")
  await deps.mail?.(email, ja ? `【Aipictors】異議申し立てを受け付けました（${caseNo}）` : `[Aipictors] We received your counter-notice (${caseNo})`,
    ja
      ? `Aipictors 運営です。異議申し立てを受け付けました。\n\n受付番号: ${caseNo}\n元の申請: ${parentCaseNo}\n\n申立人に異議申し立てがあったことをお伝えします。申立人から ${dateLabel(deadline)} までに法的な手続き（訴訟の提起など）の連絡がない場合は、対象のモデルを復元します（土日を除く${COUNTER_BUSINESS_DAYS}営業日。祝日は数えません）。\n\n著作権ポリシー: ${SITE}/copyright\n\nAipictors運営`
      : `This is the Aipictors team. We received your counter-notice.\n\nCase number: ${caseNo}\nOriginal notice: ${parentCaseNo}\n\nWe will tell the complainant about your counter-notice. If we do not hear of legal action from them by ${dateLabel(deadline)} (${COUNTER_BUSINESS_DAYS} business days, excluding weekends; holidays are not counted), we will restore the model.\n\nCopyright policy: ${SITE}/en/copyright\n\nAipictors Team`,
  ).catch(() => false)
  const parentJa = !parent.locale || parent.locale.startsWith("ja")
  await deps.mail?.(parent.claimant_email, parentJa ? `【Aipictors】異議申し立てがありました（${parentCaseNo}）` : `[Aipictors] A counter-notice was filed (${parentCaseNo})`,
    parentJa
      ? `Aipictors 運営です。受付番号 ${parentCaseNo} の申請について、投稿者から異議申し立てがありました。\n\n投稿者の言い分:\n${statement.slice(0, 1500)}\n\n${dateLabel(deadline)}（土日を除く${COUNTER_BUSINESS_DAYS}営業日）までに、法的な手続き（訴訟の提起など）をとったことを、このメールではなくお問い合わせ（${SITE}/contact）から受付番号つきでご連絡ください。ご連絡がない場合は、対象のモデルを復元します。\n\nAipictors運営`
      : `This is the Aipictors team. The uploader filed a counter-notice for case ${parentCaseNo}.\n\nUploader's statement:\n${statement.slice(0, 1500)}\n\nIf you take legal action (for example, file a lawsuit), please tell us through the contact page (${SITE}/contact) with the case number by ${dateLabel(deadline)} (${COUNTER_BUSINESS_DAYS} business days, excluding weekends). Otherwise we will restore the model.\n\nAipictors Team`,
  ).catch(() => false)
  return { caseNo, parentCaseNo, deadlineAt: deadline }
}

// ---- 一覧・詳細（運営） ----

export const listCopyrightClaims = async (db: Db, query: { status?: string; kind?: string; limit?: string; offset?: string }) => {
  const limit = Math.max(1, Math.min(100, Number.parseInt(String(query.limit ?? "50"), 10) || 50))
  const offset = Math.max(0, Number.parseInt(String(query.offset ?? "0"), 10) || 0)
  const where: string[] = []
  const params: unknown[] = []
  if (query.status) {
    params.push(query.status)
    where.push(`status = $${params.length}`)
  }
  if (query.kind === "notice" || query.kind === "counter") {
    params.push(query.kind)
    where.push(`kind = $${params.length}`)
  }
  params.push(limit, offset)
  const rows = await db.query<ClaimRow>(
    `SELECT * FROM copyright_claims ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  )
  const counts = await db.query<{ status: string; n: number | string }>("SELECT status, COUNT(*) AS n FROM copyright_claims GROUP BY status")
  return {
    claims: rows.map(toClaim),
    counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])),
  }
}

export const getCopyrightClaim = async (db: Db, caseNo: string) => {
  const row = await db.queryOne<ClaimRow>("SELECT * FROM copyright_claims WHERE case_no = $1", [caseNo.toUpperCase()])
  if (!row) throw bad("NOT_FOUND", "申請が見つかりません", 404)
  const events = await db.query<{ actor: string; event: string; detail: string | null; created_at: number }>(
    "SELECT actor, event, detail, created_at FROM copyright_claim_events WHERE case_no = $1 ORDER BY id",
    [row.case_no],
  )
  const modelIds = parseArray(row.target_model_ids)
  const models = modelIds.length
    ? await db.query<{ id: string; name: string; status: string; user_id: string; source_url: string | null; source_creator: string | null; disabled_reason: string | null }>(
        "SELECT id, name, status, user_id, source_url, source_creator, disabled_reason FROM user_models WHERE id IN (SELECT value FROM json_each($1))",
        [JSON.stringify(modelIds)],
      )
    : []
  return {
    claim: toClaim(row),
    events: events.map((e) => ({ actor: e.actor, event: e.event, detail: e.detail, createdAt: Number(e.created_at) })),
    models: models.map((m) => ({
      id: m.id, name: m.name, status: m.status, userId: m.user_id, sourceUrl: m.source_url, sourceCreator: m.source_creator, disabledReason: m.disabled_reason,
    })),
  }
}

// ---- モデルの停止・復元・通知 ----

const notifyUploader = async (activity: D1Database | null | undefined, userId: string, message: string, now: number) => {
  if (!activity) return
  const id = Number.parseInt(userId, 10)
  if (!Number.isFinite(id) || id <= 0) return
  try {
    await activity
      .prepare(
        `INSERT INTO notifications (userId, workId, comment, stampId, ownerUserId, notifyInnerCount, notifyType, notifyTime, commentId)
         VALUES (?1, 0, ?2, -1, -1, 0, 6, ?3, 0)`,
      )
      .bind(id, message, jstWall(now))
      .run()
  } catch (error) {
    console.warn(JSON.stringify({ event: "copyright.notify_failed", userId, error: String(error) }))
  }
}

const truncate = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)

type ModelRow = { id: string; user_id: string; name: string; status: string; source_url: string | null; source_creator: string | null; disabled_reason: string | null }

const loadModels = (db: Db, ids: string[]) =>
  ids.length
    ? db.query<ModelRow>(
        "SELECT id, user_id, name, status, source_url, source_creator, disabled_reason FROM user_models WHERE id IN (SELECT value FROM json_each($1)) AND status <> 'DELETED'",
        [JSON.stringify(ids)],
      )
    : Promise.resolve([] as ModelRow[])

/** 権利者の申請でモデルを公開停止にする（READY のものだけ。復元できる停止）。停止した数を返す */
export const suspendModelsForClaim = async (deps: CopyrightDeps, caseNo: string, modelIds: string[]) => {
  const { db, now } = deps
  const models = await loadModels(db, modelIds)
  let suspended = 0
  for (const m of models) {
    if (m.status !== "READY") continue
    await db.execute("UPDATE user_models SET status = 'DISABLED', disabled_reason = $2, updated_at = $3 WHERE id = $1 AND status = 'READY'", [
      m.id, `copyright:${caseNo}`, now,
    ])
    suspended += 1
    await notifyUploader(
      deps.activity,
      m.user_id,
      `登録したモデル「${truncate(m.name, 40)}」を、権利者からの著作権の申請（受付番号 ${caseNo}）により公開停止にしました。誤りだと考える場合は、${SITE}/copyright/counter?case=${caseNo} から異議申し立てができます。/models/u/${m.id}`,
      now,
    )
  }
  return suspended
}

export const restoreModelsForClaim = async (deps: CopyrightDeps, caseNo: string, modelIds: string[]) => {
  const { db, now } = deps
  const models = await loadModels(db, modelIds)
  let restored = 0
  for (const m of models) {
    if (m.status !== "DISABLED" || m.disabled_reason !== `copyright:${caseNo}`) continue
    await db.execute("UPDATE user_models SET status = 'READY', disabled_reason = NULL, updated_at = $2 WHERE id = $1 AND status = 'DISABLED'", [m.id, now])
    restored += 1
    await notifyUploader(
      deps.activity,
      m.user_id,
      `モデル「${truncate(m.name, 40)}」の公開停止（受付番号 ${caseNo}）を解除しました。異議申し立てから所定の期間内に、申立人から法的な手続きの連絡がなかったためです。/models/u/${m.id}`,
      now,
    )
  }
  return restored
}

// ---- 自動の本人確認 ----

type Verdict = { ok: boolean; note: string; found: boolean }

const BROWSER_UA = "Mozilla/5.0 (compatible; AipictorsCopyrightBot/1.0; +https://www.aipictors.com/copyright)"

const civitaiHeaders = (deps: CopyrightDeps) => {
  const headers: Record<string, string> = { accept: "application/json", "user-agent": BROWSER_UA }
  if (deps.civitaiToken) headers.authorization = `Bearer ${deps.civitaiToken}`
  return headers
}

const civitaiModelId = (url: string) => {
  try {
    const u = new URL(url)
    if (!/^(www\.)?civitai\.(com|green)$/i.test(u.hostname)) return null
    const m = /^\/models\/(\d{1,12})(?:\/|$)/.exec(u.pathname)
    return m ? m[1] : null
  } catch {
    return null
  }
}

const civitaiUserName = (url: string) => {
  try {
    const u = new URL(url)
    if (!/^(www\.)?civitai\.(com|green)$/i.test(u.hostname)) return null
    const m = /^\/user\/([^/]{1,100})(?:\/|$)/.exec(u.pathname)
    return m ? decodeURIComponent(m[1]) : null
  } catch {
    return null
  }
}

/** 申立人が示した 1 つのページから、(Civitai の作者名, 受付番号が書かれているか) を取り出す。作者名が分からないページは creator = null */
const inspectProofPage = async (deps: CopyrightDeps, url: string, caseNo: string): Promise<{ creator: string | null; found: boolean; error?: string }> => {
  const needle = caseNo.toLowerCase()
  const modelId = civitaiModelId(url)
  try {
    if (modelId) {
      const res = await deps.fetch(`https://civitai.com/api/v1/models/${modelId}`, { headers: civitaiHeaders(deps), signal: AbortSignal.timeout(15_000) })
      if (!res.ok) return { creator: null, found: false, error: `Civitai ${res.status}` }
      const model = (await res.json()) as { creator?: { username?: string | null } | null; description?: string | null; name?: string | null }
      const hay = `${model.description ?? ""} ${model.name ?? ""}`.toLowerCase()
      return { creator: model.creator?.username ?? null, found: hay.includes(needle) }
    }
    const userName = civitaiUserName(url)
    const res = await deps.fetch(url, { headers: { "user-agent": BROWSER_UA, accept: "text/html,application/json" }, signal: AbortSignal.timeout(15_000), redirect: "follow" })
    if (!res.ok) return { creator: userName, found: false, error: `HTTP ${res.status}` }
    const body = (await res.text()).slice(0, 2_000_000).toLowerCase()
    return { creator: userName, found: body.includes(needle) }
  } catch (error) {
    return { creator: null, found: false, error: String((error as Error)?.message ?? error).slice(0, 100) }
  }
}

/** 1 件の申請の自動確認。モデルがすべて Civitai 取り込みで、作者が一致し、受付番号が見つかったときだけ ok */
export const verifyNoticeAutomatically = async (deps: CopyrightDeps, claim: ClaimRow): Promise<Verdict & { manual?: boolean }> => {
  if (claim.claimant_role !== "owner") return { ok: false, found: false, manual: true, note: "代理人の申請のため、運営が確認します" }
  const modelIds = parseArray(claim.target_model_ids)
  const targetUrls = parseArray(claim.target_urls)
  if (modelIds.length === 0 || modelIds.length !== targetUrls.length) {
    return { ok: false, found: false, manual: true, note: "対象がみんなのモデル以外（投稿作品など）を含むため、運営が確認します" }
  }
  const models = await loadModels(deps.db, modelIds)
  if (models.length !== modelIds.length) return { ok: false, found: false, manual: true, note: "対象のモデルが見つからないものがあります。運営が確認します" }
  for (const m of models) {
    if (!m.source_url || !m.source_creator || !civitaiModelId(m.source_url)) {
      return { ok: false, found: false, manual: true, note: `モデル ${m.id} は Civitai からの取り込みではない（または作者の記録がない）ため、運営が確認します` }
    }
  }
  const proofs = parseArray(claim.proof_urls)
  if (proofs.length === 0) return { ok: false, found: false, note: "本人確認に使うページ（Civitai の自分のモデルかプロフィール）が入力されていません" }
  const creators = new Set<string>()
  let found = false
  const notes: string[] = []
  for (const url of proofs) {
    const r = await inspectProofPage(deps, url, claim.case_no)
    if (r.error) notes.push(`${url}: ${r.error}`)
    if (r.found && r.creator) {
      found = true
      creators.add(r.creator.toLowerCase())
    } else if (r.found) {
      notes.push(`${url}: 受付番号は見つかったが、Civitai の作者名を特定できない`)
    }
  }
  if (!found) return { ok: false, found: false, note: notes.join(" / ") || "受付番号がまだ見つかりません" }
  const mismatched = models.filter((m) => !creators.has(String(m.source_creator).toLowerCase()))
  if (mismatched.length > 0) {
    return { ok: false, found: true, manual: true, note: `受付番号は見つかったが、作者名（${[...creators].join(", ")}）がモデルの取り込み元の作者（${mismatched.map((m) => m.source_creator).join(", ")}）と一致しない。運営が確認します` }
  }
  return { ok: true, found: true, note: `Civitai の作者 ${[...creators].join(", ")} のページに受付番号を確認、取り込み元の作者と一致` }
}

/** 申請を 1 件処理する（cron と運営の「もう一度確認」から呼ぶ） */
export const processNotice = async (deps: CopyrightDeps, claim: ClaimRow) => {
  const { db, now } = deps
  const verdict = await verifyNoticeAutomatically(deps, claim)
  if (verdict.ok) {
    const suspended = await suspendModelsForClaim(deps, claim.case_no, parseArray(claim.target_model_ids))
    await db.execute(
      `UPDATE copyright_claims SET status = 'actioned', verification = 'verified', verification_note = $2, action_taken = $3, updated_at = $4 WHERE case_no = $1`,
      [claim.case_no, verdict.note, `auto: ${suspended} model(s) suspended`, now],
    )
    await logEvent(db, claim.case_no, "system", "auto_suspended", `${verdict.note} / suspended=${suspended}`, now)
    const ja = !claim.locale || claim.locale.startsWith("ja")
    await deps.mail?.(
      claim.claimant_email,
      ja ? `【Aipictors】対象のモデルを公開停止にしました（${claim.case_no}）` : `[Aipictors] We suspended the model (${claim.case_no})`,
      ja
        ? `Aipictors 運営です。受付番号 ${claim.case_no} の申請で本人確認ができたため、対象のモデルを公開停止にしました（削除ではなく、復元できる停止です）。\n\n投稿者から異議申し立てがあった場合は、お伝えします。\n\nAipictors運営`
        : `This is the Aipictors team. We verified your notice (${claim.case_no}) and suspended the model (a reversible suspension, not a deletion).\n\nIf the uploader files a counter-notice, we will tell you.\n\nAipictors Team`,
    ).catch(() => false)
    return "actioned"
  }
  const waited = now - claim.created_at
  if (verdict.manual || (!verdict.found && waited >= VERIFY_WAIT_SECONDS)) {
    const note = verdict.manual ? verdict.note : `${verdict.note}（申請から ${Math.floor(waited / 86400)} 日、受付番号を確認できていません）`
    await db.execute("UPDATE copyright_claims SET status = 'needs_staff', verification = 'manual', verification_note = $2, updated_at = $3 WHERE case_no = $1", [claim.case_no, note, now])
    await logEvent(db, claim.case_no, "system", "needs_staff", note, now)
    return "needs_staff"
  }
  await db.execute("UPDATE copyright_claims SET status = 'verifying', verification_note = $2, updated_at = $3 WHERE case_no = $1", [claim.case_no, verdict.note, now])
  return "verifying"
}

/** 5 分ごとの自動実行から。受付済み・確認待ちの申請を最大 limit 件確かめる */
export const processPendingCopyrightClaims = async (deps: CopyrightDeps, limit = 5) => {
  const rows = await deps.db.query<ClaimRow>(
    "SELECT * FROM copyright_claims WHERE kind = 'notice' AND status IN ('received', 'verifying') ORDER BY created_at LIMIT $1",
    [limit],
  )
  const out = { checked: 0, actioned: 0, needsStaff: 0 }
  for (const row of rows) {
    out.checked += 1
    const result = await processNotice(deps, row).catch((error) => {
      console.warn(JSON.stringify({ event: "copyright.process_failed", caseNo: row.case_no, error: String(error) }))
      return null
    })
    if (result === "actioned") out.actioned += 1
    if (result === "needs_staff") out.needsStaff += 1
  }
  return out
}

// ---- 運営の操作・期限 ----

/** 異議申し立ての期限が来て、復元してよいもの（申立人から法的な手続きの連絡がない） */
export const listDueCounters = async (db: Db, now: number) =>
  (
    await db.query<ClaimRow>(
      `SELECT c.* FROM copyright_claims c
        WHERE c.kind = 'counter' AND c.status = 'counter_waiting' AND c.deadline_at <= $1
          AND NOT EXISTS (SELECT 1 FROM copyright_claims p WHERE p.case_no = c.parent_case_no AND p.legal_action_at IS NOT NULL)
        ORDER BY c.deadline_at`,
      [now],
    )
  ).map(toClaim)

export const copyrightActions = ["suspend", "restore", "reject", "close", "legal_action", "note", "reverify", "needs_staff"] as const

export const applyCopyrightAction = async (deps: CopyrightDeps, caseNoInput: string, input: Record<string, unknown>, actor: string) => {
  const { db, now } = deps
  const action = String(input.action ?? "")
  if (!(copyrightActions as readonly string[]).includes(action)) throw bad("INVALID_INPUT", `action は ${copyrightActions.join(" / ")} のいずれかです`)
  const note = typeof input.note === "string" ? input.note.trim().slice(0, 1000) : ""
  const row = await db.queryOne<ClaimRow>("SELECT * FROM copyright_claims WHERE case_no = $1", [caseNoInput.toUpperCase()])
  if (!row) throw bad("NOT_FOUND", "申請が見つかりません", 404)
  const modelIds = parseArray(row.target_model_ids)
  const parentCaseNo = row.kind === "counter" ? row.parent_case_no! : row.case_no
  let result: Record<string, unknown> = {}
  if (action === "suspend") {
    const n = await suspendModelsForClaim(deps, parentCaseNo, modelIds)
    await db.execute("UPDATE copyright_claims SET status = 'actioned', action_taken = $2, staff_note = COALESCE(NULLIF($3, ''), staff_note), updated_at = $4 WHERE case_no = $1", [
      row.case_no, `staff: ${n} model(s) suspended`, note, now,
    ])
    result = { suspended: n }
  } else if (action === "restore") {
    const parent = row.kind === "counter" ? await db.queryOne<ClaimRow>("SELECT * FROM copyright_claims WHERE case_no = $1", [parentCaseNo]) : row
    const targets = parseArray(parent?.target_model_ids)
    const n = await restoreModelsForClaim(deps, parentCaseNo, targets)
    await db.execute("UPDATE copyright_claims SET status = $2, action_taken = $3, closed_at = $4, updated_at = $4 WHERE case_no = $1", [
      row.case_no, row.kind === "counter" ? "restored" : "closed", `${actor}: ${n} model(s) restored`, now,
    ])
    if (row.kind === "counter") await db.execute("UPDATE copyright_claims SET status = 'closed', closed_at = $2, updated_at = $2 WHERE case_no = $1", [parentCaseNo, now])
    if (parent) {
      const ja = !parent.locale || parent.locale.startsWith("ja")
      await deps.mail?.(
        parent.claimant_email,
        ja ? `【Aipictors】対象のモデルの公開停止を解除しました（${parentCaseNo}）` : `[Aipictors] We restored the model (${parentCaseNo})`,
        ja
          ? `Aipictors 運営です。受付番号 ${parentCaseNo} の件は、投稿者からの異議申し立てから所定の期間内に法的な手続きのご連絡をいただけなかったため、対象のモデルの公開停止を解除しました。\n\nAipictors運営`
          : `This is the Aipictors team. We did not hear of legal action within the period after the uploader's counter-notice for case ${parentCaseNo}, so we restored the model.\n\nAipictors Team`,
      ).catch(() => false)
    }
    result = { restored: n }
  } else if (action === "reject" || action === "close") {
    await db.execute("UPDATE copyright_claims SET status = $2, staff_note = COALESCE(NULLIF($3, ''), staff_note), closed_at = $4, updated_at = $4 WHERE case_no = $1", [
      row.case_no, action === "reject" ? "rejected" : "closed", note, now,
    ])
  } else if (action === "legal_action") {
    await db.execute("UPDATE copyright_claims SET legal_action_at = $2, staff_note = COALESCE(NULLIF($3, ''), staff_note), updated_at = $2 WHERE case_no = $1", [parentCaseNo, now, note])
  } else if (action === "reverify") {
    await db.execute("UPDATE copyright_claims SET status = 'received', verification = 'pending', created_at = $2, updated_at = $2 WHERE case_no = $1 AND kind = 'notice'", [row.case_no, now])
  } else if (action === "needs_staff") {
    await db.execute("UPDATE copyright_claims SET status = 'needs_staff', staff_note = COALESCE(NULLIF($2, ''), staff_note), updated_at = $3 WHERE case_no = $1", [row.case_no, note, now])
  } else if (note) {
    await db.execute("UPDATE copyright_claims SET staff_note = $2, updated_at = $3 WHERE case_no = $1", [row.case_no, note, now])
  }
  // 申立人へのメッセージ（運営が書いた文をそのまま送る）
  const message = typeof input.message === "string" ? input.message.trim().slice(0, 3000) : ""
  if (message) {
    const ja = !row.locale || row.locale.startsWith("ja")
    await deps.mail?.(row.claimant_email, ja ? `【Aipictors】受付番号 ${row.case_no} について` : `[Aipictors] About case ${row.case_no}`, `${message}\n\n${ja ? "Aipictors運営" : "Aipictors Team"}`).catch(() => false)
  }
  await logEvent(db, row.case_no, actor, action, note || null, now)
  return { caseNo: row.case_no, action, ...result }
}

export const sendCopyrightMail = async (
  env: { RESEND_API_KEY?: string; RESEND_FROM_EMAIL?: string },
  to: string,
  subject: string,
  body: string,
) => {
  if (!env.RESEND_API_KEY || !to) return false
  const from = `Aipictors <${env.RESEND_FROM_EMAIL ?? "noreply@info.aipictors.com"}>`
  const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: [to], subject, html: `<div style="white-space:pre-wrap;font-family:sans-serif">${escape(body)}</div>`, text: body }),
    signal: AbortSignal.timeout(15_000),
  })
  return response.ok
}
