// 更新・削除・利用の記録・ファイルの配信
import { UserModelError, isUserModelId } from "./common"
import type { Db, UserModelDeps } from "./common"
import { bad, parseAuthorship, parseEditable, requireUserId, sourceRequiredError } from "./input"
import { requireRow } from "./queries"
import { isAdminRatingLocked, stricterRating, textRatingFloor, toUserModelRating } from "./rating-guard"
import { parseJsonArray, parseRecommendedSettings, readRecommendedSettings, toUserModel } from "./serialize"
import type { UserModelRecommendedSettings, UserModelRow } from "./serialize"
import { abortQuietly, shaLockKey } from "./upload"
// ---- 公開範囲 ----

const alreadyPublic = () =>
  new UserModelError(409, "ALREADY_PUBLIC", "公開したモデルは非公開に戻せません。公開をやめたいときは運営にご連絡ください")

/** 非公開 → 公開（本人だけ。すでに公開なら何もしない）。逆向きの API は無い */
export const publishUserModel = async (db: Db, id: string, userIdInput: unknown, now: number) => {
  const userId = requireUserId(userIdInput)
  const row = await requireRow(db, id, { userId })
  if (Number(row.is_private ?? 0) === 1) {
    await db.execute("UPDATE user_models SET is_private = 0, updated_at = $2 WHERE id = $1 AND is_private = 1", [row.id, now])
    // 学習の依頼の画面の「非公開」の表示も合わせる
    await db.execute("UPDATE lora_training_jobs SET is_private = 0 WHERE model_id = $1", [row.id])
  }
  return toUserModel((await requireRow(db, id, { userId })))
}

// ---- 編集・削除 ----

export const updateUserModel = async (db: Db, id: string, input: Record<string, unknown>, now: number) => {
  const userId = requireUserId(input.userId)
  const row = await requireRow(db, id, { userId })
  // 公開 → 非公開は受け付けない（一度公開したら戻せない）。非公開 → 公開は publishUserModel と同じ
  if (input.isPrivate === true && Number(row.is_private ?? 0) !== 1) throw alreadyPublic()
  if (input.isPrivate === false && Number(row.is_private ?? 0) === 1) await publishUserModel(db, id, userId, now)
  const e = parseEditable(input)
  if (e.baseModel === "MOSS" && row.kind !== "CHECKPOINT") {
    throw bad("UNSUPPORTED_BASE_MODEL", "MOSS Image はチェックポイントだけ選べます（LoRA にはまだ対応していません）")
  }
  if (e.baseModel === "ZIMAGE" && row.kind !== "LORA") {
    throw bad("UNSUPPORTED_BASE_MODEL", "Z-Image は LoRA だけ選べます（チェックポイントにはまだ対応していません）")
  }
  // サムネイルは消せない。残っている画像があればその 1 枚目にする
  const nextSamples = e.sampleImageUrls ?? parseJsonArray(row.sample_image_urls)
  const nextThumbnailUrl =
    e.thumbnailUrl === null ? (nextSamples[0] ?? null) : e.thumbnailUrl
  if (e.thumbnailUrl === null && nextThumbnailUrl === null) {
    throw bad("THUMBNAIL_REQUIRED", "サムネイルは外せません。別の画像を設定してください")
  }

  // 他の項目だけ直したときは、自動で入れた印を残す（中身が変わったら登録者のもの）
  const currentSettings = readRecommendedSettings(row.recommended_settings)
  const withoutSource = (settings: UserModelRecommendedSettings | null | undefined) =>
    settings ? parseRecommendedSettings({ ...settings, source: undefined, sampleCount: undefined }) : null
  const isSettingsUnchanged =
    e.recommendedSettings !== undefined &&
    JSON.stringify(withoutSource(e.recommendedSettings)) === JSON.stringify(withoutSource(currentSettings))
  const nextSettings = isSettingsUnchanged ? currentSettings : e.recommendedSettings

  // 作者の申告。Civitai から自動で入れた出典（ライセンスあり・取り込み）は登録者が変えられない
  const a = parseAuthorship(input)
  const sourceEditable = !row.source_license && !row.import_status
  let authorship: { isOriginal: number; url: string | null; creator: string | null } | null = null
  if (sourceEditable && a.isOriginal === true) {
    authorship = { isOriginal: 1, url: null, creator: null }
  } else if (sourceEditable && a.isOriginal === false) {
    if (!a.sourceUrl || !a.sourceCreator) throw sourceRequiredError()
    authorship = { isOriginal: 0, url: a.sourceUrl, creator: a.sourceCreator }
  }
  // 年齢区分は下限（自動の判定・通報）より下げられない。名前・タグ・トリガーワードに R-18 の語を入れたときはその場で上げる
  const currentFloor = toUserModelRating(row.min_rating)
  const textFloor = isAdminRatingLocked(row)
    ? null
    : textRatingFloor({
        name: e.name ?? row.name,
        tags: e.tags ?? parseJsonArray(row.tags),
        triggerWords: e.triggerWords ?? row.trigger_words,
      })
  const nextFloor = stricterRating(currentFloor, textFloor)
  const nextRating = stricterRating(e.rating ?? toUserModelRating(row.rating), nextFloor)
  const updated = await db.queryOne<UserModelRow>(
    `UPDATE user_models SET
        name = COALESCE($2, name),
        description = COALESCE($3, description),
        base_model = COALESCE($4, base_model),
        trigger_words = COALESCE($5, trigger_words),
        recommended_weight = COALESCE($6, recommended_weight),
        rating = COALESCE($7, rating),
        tags = COALESCE($8, tags),
        thumbnail_url = CASE WHEN $9 THEN $10 ELSE thumbnail_url END,
        sample_image_urls = COALESCE($11, sample_image_urls),
        updated_at = $12,
        recommended_settings = CASE WHEN $13 THEN $14 ELSE recommended_settings END,
        recommended_settings_auto_at = CASE WHEN $13 THEN COALESCE(recommended_settings_auto_at, $12) ELSE recommended_settings_auto_at END,
        is_original = CASE WHEN $15 THEN $16 ELSE is_original END,
        source_url = CASE WHEN $15 THEN $17 ELSE source_url END,
        source_creator = CASE WHEN $15 THEN $18 ELSE source_creator END,
        min_rating = COALESCE($19, min_rating),
        min_rating_reason = CASE WHEN $20 THEN 'text' ELSE min_rating_reason END
      WHERE id = $1 AND status <> 'DELETED'
      RETURNING *`,
    [
      row.id,
      e.name ?? null,
      e.description ?? null,
      e.baseModel ?? null,
      e.triggerWords ?? null,
      e.recommendedWeight ?? null,
      nextRating ?? null,
      e.tags ? JSON.stringify(e.tags) : null,
      nextThumbnailUrl !== undefined,
      nextThumbnailUrl ?? null,
      e.sampleImageUrls ? JSON.stringify(e.sampleImageUrls) : null,
      now,
      e.recommendedSettings !== undefined,
      nextSettings ? JSON.stringify(nextSettings) : null,
      authorship !== null,
      authorship?.isOriginal ?? null,
      authorship?.url ?? null,
      authorship?.creator ?? null,
      nextFloor,
      nextFloor !== currentFloor,
    ],
  )
  if (!updated) throw new UserModelError(404, "NOT_FOUND", "モデルが見つかりません")
  return toUserModel(updated)
}

// 論理削除。同じファイルを参照する行が残っていなければ R2 からも削除する。
// 登録を終えたモデル（READY・DISABLED）は作者が削除できない（ほかの人の作品や生成で使われているため。枠は毎月 1 日に戻る）。
// 削除できるのはアップロード中のものだけ（中止と同じ）
export const deleteUserModel = async (deps: UserModelDeps, id: string, userIdInput: unknown) => {
  const userId = requireUserId(userIdInput)
  const row = await requireRow(deps.db, id, { userId })
  if (row.status !== "UPLOADING") {
    throw new UserModelError(403, "DELETE_NOT_ALLOWED", "登録したモデルは削除できません。公開をやめたいときは運営にご連絡ください")
  }
  // 参照数は削除する行を除いて数えるので、更新の前でも後でも同じ（1 つのトランザクション）
  const [refsResult, deletedResult] = await deps.db.batch([
    {
      text: `SELECT COUNT(*) AS refs FROM user_models WHERE r2_key = $4 AND status <> 'DELETED' AND id <> $1`,
      params: [row.id, userId, deps.now, row.r2_key],
    },
    {
      text: `UPDATE user_models SET status = 'DELETED', upload_id = NULL, updated_at = $3
         WHERE id = $1 AND user_id = $2 AND status <> 'DELETED'
        RETURNING id`,
      params: [row.id, userId, deps.now, row.r2_key],
    },
  ])
  const result = { deleted: deletedResult.rows[0]?.id ?? null, refs: refsResult.rows[0]?.refs ?? 0 }
  if (!result?.deleted) throw new UserModelError(404, "NOT_FOUND", "モデルが見つかりません")
  let fileDeleted = false
  if (row.status === "UPLOADING") {
    await abortQuietly(deps.bucket, row.r2_key, row.upload_id)
  } else if (Number(result.refs) === 0) {
    await deps.bucket.delete(row.r2_key)
    fileDeleted = true
  }
  return { modelId: row.id, status: "DELETED" as const, fileDeleted }
}

// ---- 生成側から ----

export const markUserModelUsed = async (db: Db, id: string, countInput: unknown, now: number) => {
  const count = countInput === undefined ? 1 : Number(countInput)
  if (!Number.isInteger(count) || count < 1 || count > 1000) throw bad("INVALID_INPUT", "count は 1〜1000 です")
  const row = isUserModelId(id)
    ? await db.queryOne<{ use_count: number | string; last_used_at: number | string }>(
        `UPDATE user_models SET use_count = use_count + $2, last_used_at = $3
          WHERE id = $1 AND status IN ('READY', 'DISABLED') RETURNING use_count, last_used_at`,
        [id, count, now],
      )
    : null
  if (!row) throw new UserModelError(404, "NOT_FOUND", "モデルが見つかりません")
  return { id, useCount: Number(row.use_count), lastUsedAt: Number(row.last_used_at) }
}

// GPU 側がダウンロード後に計算した sha256 を報告する。不一致なら同じファイルを参照する READY の行をすべて DISABLED に
export const verifyUserModelFile = async (db: Db, id: string, sha256Input: unknown, now: number) => {
  const actual = typeof sha256Input === "string" ? sha256Input.toLowerCase() : ""
  if (!/^[0-9a-f]{64}$/.test(actual)) throw bad("INVALID_INPUT", "sha256 が不正です")
  const row = await requireRow(db, id)
  if (actual === row.sha256) {
    await db.execute("UPDATE user_models SET verified_at = $2 WHERE r2_key = $1 AND verified_at IS NULL", [row.r2_key, now])
    return { id: row.id, ok: true, disabledCount: 0 }
  }
  const disabled = await db.query<{ id: string }>(
    `UPDATE user_models SET status = 'DISABLED', disabled_reason = $2, updated_at = $3
      WHERE r2_key = $1 AND status = 'READY' RETURNING id`,
    [row.r2_key, `sha256 mismatch: ${actual}`, now],
  )
  console.warn(JSON.stringify({ event: "user_models.sha256_mismatch", id: row.id, expected: row.sha256, actual }))
  return { id: row.id, ok: false, disabledCount: disabled.length }
}

// Range: bytes=a-b / bytes=a- / bytes=-n（単一範囲のみ）
export const parseRangeHeader = (header: string | null | undefined, size: number) => {
  if (!header) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m || (m[1] === "" && m[2] === "")) return "invalid" as const
  let start: number
  let end: number
  if (m[1] === "") {
    const suffix = Number(m[2])
    if (suffix === 0) return "invalid" as const
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1)
  }
  if (start >= size || start > end) return "invalid" as const
  return { offset: start, length: end - start + 1 }
}

export const getUserModelFileResponse = async (deps: Pick<UserModelDeps, "db" | "bucket">, id: string, rangeHeader: string | null) => {
  const row = await requireRow(deps.db, id, { statuses: ["READY"] })
  const size = Number(row.size_bytes)
  const range = parseRangeHeader(rangeHeader, size)
  if (range === "invalid") {
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } })
  }
  const object = await deps.bucket.get(row.r2_key, range ? { range } : undefined)
  if (!object || !("body" in object) || !object.body) {
    throw new UserModelError(404, "FILE_MISSING", "モデルのファイルが見つかりません")
  }
  const headers = new Headers({
    "content-type": "application/octet-stream",
    "content-disposition": `attachment; filename="user_${row.id}.safetensors"`,
    "accept-ranges": "bytes",
    "cache-control": "no-store",
    "x-model-sha256": row.sha256,
    "x-model-size": String(size),
  })
  if (object.httpEtag) headers.set("etag", object.httpEtag)
  if (range) {
    headers.set("content-length", String(range.length))
    headers.set("content-range", `bytes ${range.offset}-${range.offset + range.length - 1}/${size}`)
    return new Response(object.body, { status: 206, headers })
  }
  headers.set("content-length", String(size))
  return new Response(object.body, { status: 200, headers })
}
