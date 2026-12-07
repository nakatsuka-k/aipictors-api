// 通報と非表示
import { USER_MODEL_RATINGS } from "./common"
import type { Db } from "./common"
import { bad, oneOf } from "./input"
import { getRow, requireRow } from "./queries"
import {
  applyRatingFloor,
  isAdminRatingLocked,
  isStricterRating,
  notifyRatingRaised,
  resolveRatingReports,
  textRatingFloor,
  toUserModelRating,
} from "./rating-guard"
import { parseJsonArray, toUserModel } from "./serialize"
import type { UserModelRow } from "./serialize"
// ---- モデレーション（通報・無効化） ----

export const USER_MODEL_REPORT_REASONS = ["COPYRIGHT", "REAL_PERSON", "ILLEGAL", "WRONG_RATING", "BROKEN", "SPAM", "OTHER"] as const

// 未解決の通報がこの件数を超えたモデルは自動で一覧から外す（管理者が確認して戻せる）
export const USER_MODEL_AUTO_HIDE_REPORTS = 5

// 年齢区分の通報（WRONG_RATING）がこの人数になったら、運営が見なくても R-18 にする。
// R-18 は全年齢の一覧から外れてサムネイルがぼかされるだけで、モデルは今までどおり使える（取り違えても運営が戻せる）
export const USER_MODEL_RATING_REPORTS = 2

// 画像・内容の通報。届いたら 5 分ごとの自動の判定（Civitai の区分・サムネイルと作例の画像）をもう一度回す
const RECHECK_REASONS: readonly string[] = ["WRONG_RATING", "ILLEGAL"]

/**
 * 通報を受けたときの年齢区分の自動対応（運営が見なくても動く）:
 * 1. 名前・タグ・トリガーワードの語をその場で見る
 * 2. 区分の通報が USER_MODEL_RATING_REPORTS 人になったら R-18 にする
 * 3. 画像の判定をやり直す印を付ける（次の 5 分ごとの確認で Civitai の区分と画像を見る）
 * 運営が決めた区分のモデルは変えない
 */
const handleRatingReport = async (
  db: Db,
  row: UserModelRow,
  reason: string,
  now: number,
  activity: D1Database | null | undefined,
) => {
  if (!RECHECK_REASONS.includes(reason) || isAdminRatingLocked(row)) return null
  await db.execute("UPDATE user_models SET rating_checked_images = NULL WHERE id = $1", [row.id])
  let raisedTo: string | null = null
  const textFloor = textRatingFloor({ name: row.name, tags: parseJsonArray(row.tags), triggerWords: row.trigger_words })
  if (textFloor) {
    const result = await applyRatingFloor(db, row, textFloor, "text", now)
    if (result.raised) raisedTo = result.to
  }
  const current = (await getRow(db, row.id)) ?? row
  if (!isStricterRating(toUserModelRating(current.rating), "R15")) {
    const votes = await db.queryOne<{ n: number | string }>(
      "SELECT COUNT(*) AS n FROM user_model_reports WHERE model_id = $1 AND reason = 'WRONG_RATING' AND resolved_at IS NULL",
      [row.id],
    )
    const count = Number(votes?.n ?? 0)
    if (count >= USER_MODEL_RATING_REPORTS) {
      const result = await applyRatingFloor(db, current, "R18", `report: ${count}`, now)
      if (result.raised) raisedTo = result.to
    }
  }
  if (raisedTo) {
    await resolveRatingReports(db, row.id, now)
    await notifyRatingRaised(activity, { userId: row.user_id, modelId: row.id, name: row.name, to: toUserModelRating(raisedTo)!, nowSec: now })
  }
  return raisedTo
}

export const reportUserModel = async (
  db: Db,
  id: string,
  input: Record<string, unknown>,
  now: number,
  opts: { activity?: D1Database | null } = {},
) => {
  const userId = typeof input.userId === "string" ? input.userId.trim() : ""
  if (!userId) throw bad("INVALID_INPUT", "userId が必要です")
  const reason = oneOf(input.reason ?? null, USER_MODEL_REPORT_REASONS, "reason")!
  const detail = typeof input.detail === "string" ? input.detail.trim().slice(0, 1000) : ""
  const row = await requireRow(db, id)
  if (row.user_id === userId) throw bad("INVALID_INPUT", "自分のモデルは通報できません")
  await db.execute(
    `INSERT INTO user_model_reports(model_id, reporter_user_id, reason, detail, created_at)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (model_id, reporter_user_id) DO UPDATE SET reason = EXCLUDED.reason, detail = EXCLUDED.detail,
        created_at = EXCLUDED.created_at, resolved_at = NULL`,
    [id, userId, reason, detail, now],
  )
  const ratingRaisedTo = await handleRatingReport(db, row, reason, now, opts.activity)
  const open = await db.queryOne<{ n: number | string }>(
    "SELECT COUNT(*) AS n FROM user_model_reports WHERE model_id = $1 AND resolved_at IS NULL",
    [id],
  )
  const openReports = Number(open?.n ?? 0)
  let autoHidden = false
  if (openReports >= USER_MODEL_AUTO_HIDE_REPORTS && row.status === "READY") {
    await db.execute(
      "UPDATE user_models SET status = 'DISABLED', disabled_reason = $2, updated_at = $3 WHERE id = $1 AND status = 'READY'",
      [id, `auto: ${openReports} reports`, now],
    )
    autoHidden = true
  }
  return { id, reported: true, openReports, autoHidden, ratingRaisedTo }
}

/**
 * 運営が年齢区分を決める（自動の判定・通報ではこれより後に変わらない。登録者は上げられるが下げられない）。
 * unlock: true で運営の決定を外して、自動の判定をやり直す
 */
export const setUserModelRatingByAdmin = async (db: Db, id: string, input: Record<string, unknown>, now: number) => {
  const row = await requireRow(db, id)
  if (input.unlock === true) {
    await db.execute(
      "UPDATE user_models SET min_rating = NULL, min_rating_reason = NULL, rating_checked_images = NULL, updated_at = $2 WHERE id = $1",
      [row.id, now],
    )
    return toUserModel((await getRow(db, id))!)
  }
  const rating = oneOf(input.rating ?? null, USER_MODEL_RATINGS, "rating")!
  await db.execute("UPDATE user_models SET rating = $2, min_rating = $2, min_rating_reason = 'admin', updated_at = $3 WHERE id = $1", [
    row.id,
    rating,
    now,
  ])
  await resolveRatingReports(db, row.id, now)
  return toUserModel((await getRow(db, id))!)
}

// 管理者による無効化 / 生成ワーカーからの sha256 不一致の通知
export const disableUserModel = async (db: Db, id: string, input: Record<string, unknown>, now: number) => {
  const reason = typeof input.reason === "string" && input.reason.trim() ? input.reason.trim().slice(0, 500) : "disabled"
  const row = await requireRow(db, id)
  if (reason === "sha256_mismatch") {
    // 同じファイルを参照するモデルはすべて使えない
    const disabled = await db.query<{ id: string }>(
      `UPDATE user_models SET status = 'DISABLED', disabled_reason = $2, updated_at = $3
        WHERE r2_key = $1 AND status = 'READY' RETURNING id`,
      [row.r2_key, reason, now],
    )
    return { id, disabledCount: disabled.length }
  }
  await db.execute("UPDATE user_models SET status = 'DISABLED', disabled_reason = $2, updated_at = $3 WHERE id = $1", [
    id,
    reason,
    now,
  ])
  await db.execute("UPDATE user_model_reports SET resolved_at = $2 WHERE model_id = $1 AND resolved_at IS NULL", [id, now])
  return { id, disabledCount: 1 }
}

export const enableUserModel = async (db: Db, id: string, now: number) => {
  await requireRow(db, id, { statuses: ["DISABLED"] })
  await db.execute("UPDATE user_models SET status = 'READY', disabled_reason = NULL, updated_at = $2 WHERE id = $1", [id, now])
  await db.execute("UPDATE user_model_reports SET resolved_at = $2 WHERE model_id = $1 AND resolved_at IS NULL", [id, now])
  return toUserModel((await getRow(db, id))!)
}

export const listUserModelReports = async (db: Db, query: { offset?: string; limit?: string }) => {
  const offset = Math.max(0, Number.parseInt(String(query.offset ?? "0"), 10) || 0)
  const limit = Math.max(1, Math.min(100, Number.parseInt(String(query.limit ?? "50"), 10) || 50))
  const rows = await db.query<UserModelRow & { report_count: number | string; reasons: string; last_reported_at: number | string }>(
    `SELECT m.*, r.report_count, r.reasons, r.last_reported_at
       FROM (SELECT model_id, COUNT(*) AS report_count, group_concat(DISTINCT reason) AS reasons,
                    MAX(created_at) AS last_reported_at
               FROM user_model_reports WHERE resolved_at IS NULL GROUP BY model_id) r
       JOIN user_models m ON m.id = r.model_id
      WHERE m.status <> 'DELETED'
      ORDER BY r.report_count DESC, r.last_reported_at DESC
      LIMIT $1 OFFSET $2`,
    [limit, offset],
  )
  return {
    reports: rows.map((row) => ({
      model: toUserModel(row),
      status: row.status,
      disabledReason: row.disabled_reason,
      reportCount: Number(row.report_count),
      reasons: String(row.reasons ?? "").split(",").filter(Boolean),
      lastReportedAt: Number(row.last_reported_at),
    })),
  }
}
