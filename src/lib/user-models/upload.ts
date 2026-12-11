// アップロード（予約・パート・完了・中止）
import {
  STALE_UPLOAD_SECONDS,
  USER_MODEL_KINDS,
  USER_MODEL_PART_SIZE,
  UserModelError,
  formatGb,
  getUserModelSettings,
  userModelMaxBytes,
  userModelTooLargeMessage,
  jstMonthRange,
  newUserModelId,
  userModelPartCount,
  userModelPartLength,
  userModelR2Key,
} from "./common"
import type { Db, ModelBucket, UserModelDeps, UserModelKind, UserModelStatus } from "./common"
import { bad, oneOf, optionalString, parseAuthorship, parseEditable, requireUserId, sourceRequiredError } from "./input"
import { getRow, getUserModelLimit, requireRow } from "./queries"
import { stricterRating, textRatingFloor } from "./rating-guard"
import type { UserModelRating } from "./rating-guard"
import { unsupportedKindMessage, type UserModelBaseModel } from "./base-models"
import { adoptDetectedBaseModel } from "./reclassify"
import { createSafetensorsValidator } from "./safetensors"
import { toUserModel } from "./serialize"
import type { UserModelRow, UserModelSourceLicense } from "./serialize"
// ---- アップロード ----

export const userLockKey = (userId: string) => `user-models:user:${userId}`

export const shaLockKey = (sha256: string) => `user-models:sha:${sha256}`

export const abortQuietly = async (bucket: ModelBucket, key: string, uploadId: string | null) => {
  if (!uploadId) return
  try {
    await bucket.resumeMultipartUpload(key, uploadId).abort()
  } catch (e) {
    console.warn(JSON.stringify({ event: "user_models.abort_failed", key, error: String(e) }))
  }
}

// URL からの取り込み（import_status あり）は Workflow が順番待ちになることもあるので長めに待つ
export const STALE_IMPORT_SECONDS = 3 * 24 * 60 * 60

export const cleanupStaleUploads = async (deps: UserModelDeps, userId: string) => {
  const where = `user_id = $1 AND status = 'UPLOADING'
           AND created_at < CASE WHEN import_status IS NULL THEN $2 ELSE $4 END`
  const params = [userId, deps.now - STALE_UPLOAD_SECONDS, deps.now, deps.now - STALE_IMPORT_SECONDS]
  // 更新前の upload_id が要るので、同じトランザクションで先に読んでから消す
  const [staleResult] = await deps.db.batch([
    { text: `SELECT id, r2_key, upload_id FROM user_models WHERE ${where}`, params },
    { text: `UPDATE user_models SET status = 'DELETED', upload_id = NULL, updated_at = $3 WHERE ${where}`, params },
  ])
  const stale = staleResult.rows as Array<{ id: string; r2_key: string; upload_id: string | null }>
  for (const row of stale) await abortQuietly(deps.bucket, row.r2_key, row.upload_id)
}

// 上限・重複を確認して行を入れる（アップロードと URL からの取り込みで共通）。同じ sha256 の READY があれば即 READY。
// existingSizeMustMatch=false（取り込み）のときは既存ファイルのサイズを使う（Civitai の申告サイズは KB 単位の概算のため）
export type ReserveUserModelInput = {
  id: string
  userId: string
  kind: UserModelKind
  sha256: string
  sizeBytes: number
  filename: string
  /** 今月登録できる合計サイズ（バイト） */
  limitBytes: number
  planType: string
  fields: Omit<ReturnType<typeof parseEditable>, "name"> & { name: string }
  source?: {
    url: string
    creator: string | null
    license: UserModelSourceLicense | null
    baseModel: string | null
  }
  /** URL からの取り込み（import_status を入れる）。アップロードで出典を入れるときは false */
  isImport?: boolean
  /** 登録者が作者か（未申告は null） */
  isOriginal?: boolean | null
  existingSizeMustMatch?: boolean
  /** 非公開で登録する（学習した LoRA を本人だけが使う）。ふつうのアップロード・取り込みは公開 */
  isPrivate?: boolean
  /** 元のモデル（Civitai）の作例から分かる年齢区分の下限。名前・タグ・トリガーワードの語はここで合わせて見る */
  minRating?: { rating: UserModelRating; reason: string } | null
}

export const reserveUserModelRow = async (deps: UserModelDeps, input: ReserveUserModelInput): Promise<"READY" | "UPLOADING"> => {
  const { id, userId, sha256, sizeBytes, limitBytes, planType, fields } = input
  const sizeMustMatch = input.existingSizeMustMatch ?? true
  // 年齢区分の下限: 選んだ区分がそれより緩ければ上げて登録する（rating-guard.ts）
  const textFloor = textRatingFloor({ name: fields.name, tags: fields.tags, triggerWords: fields.triggerWords })
  const floor = stricterRating(input.minRating?.rating, textFloor)
  const floorReason = floor === null ? null : floor === input.minRating?.rating ? input.minRating.reason : "text"
  const ctes = `WITH existing AS (
        SELECT id, size_bytes FROM user_models WHERE sha256 = $3 AND status = 'READY' ORDER BY created_at, id LIMIT 1
      ),
      mine AS (
        SELECT id FROM user_models WHERE user_id = $2 AND sha256 = $3 AND status <> 'DELETED' LIMIT 1
      ),
      uploading AS (
        SELECT id FROM user_models WHERE sha256 = $3 AND status = 'UPLOADING' LIMIT 1
      ),
      used AS (
        SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM user_models WHERE user_id = $2 AND status <> 'DELETED' AND created_at >= $25
      )`
  const params = [
      id,
      userId,
      sha256,
      input.kind,
      fields.name,
      fields.description ?? "",
      fields.baseModel ?? "OTHER",
      fields.triggerWords ?? "",
      fields.recommendedWeight ?? 0.8,
      stricterRating(fields.rating ?? "G", floor),
      JSON.stringify(fields.tags ?? []),
      fields.thumbnailUrl ?? null,
      JSON.stringify(fields.sampleImageUrls ?? []),
      input.filename,
      sizeBytes,
      userModelR2Key(sha256),
      deps.now,
      limitBytes,
      sizeMustMatch,
      input.source?.url ?? null,
      input.source?.creator ?? null,
      input.source?.license ? JSON.stringify(input.source.license) : null,
      input.source?.baseModel ?? null,
      fields.recommendedSettings ? JSON.stringify(fields.recommendedSettings) : null,
      // 上限は今月（JST）登録したファイルの合計サイズで数える
      jstMonthRange(deps.now).start,
      input.isImport ?? Boolean(input.source),
      input.isOriginal === undefined || input.isOriginal === null ? null : input.isOriginal ? 1 : 0,
      input.isPrivate ? 1 : 0,
      floor,
      floorReason,
    ]
  // 判定に使う値は INSERT の前に読む（同じトランザクション。D1 は書き込みを 1 本ずつ順に実行するのでロックは要らない）
  const [stateResult, insertResult] = await deps.db.batch([
    {
      text: `${ctes}
      SELECT (SELECT bytes FROM used) AS used_bytes,
             (SELECT id FROM mine) AS mine_id,
             (SELECT id FROM uploading) AS uploading_id,
             (SELECT id FROM existing) AS existing_id,
             (SELECT size_bytes FROM existing) AS existing_size`,
      params,
    },
    {
      text: `${ctes}
        INSERT INTO user_models(
          id, user_id, kind, name, description, base_model, trigger_words, recommended_weight, rating, tags,
          thumbnail_url, sample_image_urls, original_filename, sha256, size_bytes, r2_key, status, created_at, updated_at,
          source_url, source_creator, source_license, source_base_model, import_status, recommended_settings, is_original, is_private,
          min_rating, min_rating_reason
        )
        SELECT $1, $2, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $3,
               CASE WHEN EXISTS (SELECT 1 FROM existing) THEN (SELECT size_bytes FROM existing) ELSE $15 END, $16,
               CASE WHEN EXISTS (SELECT 1 FROM existing) THEN 'READY' ELSE 'UPLOADING' END, $17, $17,
               $20, $21, $22, $23,
               CASE WHEN $20 IS NULL OR NOT $26 THEN NULL WHEN EXISTS (SELECT 1 FROM existing) THEN 'DONE' ELSE 'QUEUED' END,
               $24, $27, $28, $29, $30
         WHERE (SELECT bytes FROM used)
               + CASE WHEN EXISTS (SELECT 1 FROM existing) THEN (SELECT size_bytes FROM existing) ELSE $15 END <= $18
           AND NOT EXISTS (SELECT 1 FROM mine)
           AND (EXISTS (SELECT 1 FROM existing) OR NOT EXISTS (SELECT 1 FROM uploading))
           AND (NOT $19 OR NOT EXISTS (SELECT 1 FROM existing) OR (SELECT size_bytes FROM existing) = $15)
        RETURNING status`,
      params,
    },
  ])
  const result = { ...stateResult.rows[0], inserted_status: insertResult.rows[0]?.status ?? null } as {
    used_bytes: number | string
    mine_id: string | null
    uploading_id: string | null
    existing_id: string | null
    existing_size: number | string | null
    inserted_status: UserModelStatus | null
  }
  if (!result?.inserted_status) {
    if (result?.mine_id) {
      throw new UserModelError(409, "ALREADY_REGISTERED", `同じファイルはすでに登録済みです（${result.mine_id}）`)
    }
    const usedBytes = Number(result?.used_bytes ?? 0)
    const fileBytes = result?.existing_id ? Number(result.existing_size) : sizeBytes
    if (usedBytes + fileBytes > limitBytes) {
      throw new UserModelError(
        409,
        "LIMIT_EXCEEDED",
        `今月登録できるモデルは合計 ${formatGb(limitBytes)} までです（${planType}・残り ${formatGb(Math.max(0, limitBytes - usedBytes))}、このファイル ${formatGb(fileBytes)}）。枠は毎月 1 日にリセットされます`,
      )
    }
    if (sizeMustMatch && result?.existing_id && Number(result.existing_size) !== sizeBytes) {
      throw bad("SIZE_MISMATCH", "sha256 とファイルサイズが一致しません")
    }
    if (result?.uploading_id) {
      throw new UserModelError(409, "ALREADY_UPLOADING", "同じファイルが他でアップロード中です。しばらくしてからやり直してください")
    }
    throw new UserModelError(500, "INSERT_FAILED", "モデルを登録できませんでした")
  }
  return result.inserted_status === "READY" ? "READY" : "UPLOADING"
}

export const createUserModelUpload = async (deps: UserModelDeps, input: Record<string, unknown>) => {
  const userId = requireUserId(input.userId)
  const kind = oneOf(input.kind, USER_MODEL_KINDS, "kind")
  if (!kind) throw bad("INVALID_INPUT", "kind が必要です")
  const filename = optionalString(input.filename, "filename", 255)
  if (!filename || !/\.safetensors$/i.test(filename)) {
    throw bad("INVALID_EXTENSION", ".safetensors 形式のファイルのみアップロードできます")
  }
  const sha256 = typeof input.sha256 === "string" ? input.sha256.toLowerCase() : ""
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw bad("INVALID_INPUT", "sha256 が不正です")
  const sizeBytes = input.sizeBytes
  if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 16) {
    throw bad("INVALID_INPUT", "sizeBytes が不正です")
  }
  const editable = parseEditable(input)
  if (!editable.name) throw bad("INVALID_INPUT", "name を入力してください")
  const authorship = parseAuthorship(input)

  const unsupportedKind = unsupportedKindMessage(editable.baseModel, kind)
  if (unsupportedKind) throw bad("UNSUPPORTED_BASE_MODEL", unsupportedKind)
  const [settings, limit] = await Promise.all([
    getUserModelSettings(deps.db),
    getUserModelLimit(deps.db, userId, input.planType, deps.now),
  ])
  if (sizeBytes > userModelMaxBytes(settings, kind, limit.planType)) {
    throw new UserModelError(400, "TOO_LARGE", userModelTooLargeMessage(settings, kind, limit.planType))
  }
  // Civitai に同じファイルがあれば、元のモデル・作者・ライセンスを出典として入れる（登録者が作者に見えないように）
  const found = deps.findBySha256 ? await deps.findBySha256(sha256) : null
  // それ以外は「自分で作った」か、元のモデルの URL と作者名の申告が要る
  const manualSource =
    authorship.isOriginal !== true && authorship.sourceUrl && authorship.sourceCreator
      ? { url: authorship.sourceUrl, creator: authorship.sourceCreator, license: null, baseModel: null }
      : null
  if (!found?.source && authorship.isOriginal !== true && !manualSource) throw sourceRequiredError()

  // サムネイルのないモデルを作らない: 選んだ画像 → Civitai の全年齢の作例の順に探す
  const samples = editable.sampleImageUrls ?? []
  const foundImages = editable.thumbnailUrl || samples.length > 0 ? null : (found?.images ?? null)
  const thumbnailUrl = editable.thumbnailUrl ?? samples[0] ?? foundImages?.thumbnailUrl
  if (!thumbnailUrl) {
    throw bad("THUMBNAIL_REQUIRED", "サムネイルにする画像を選んでください")
  }

  const { planType, limitBytes } = limit
  await cleanupStaleUploads(deps, userId)

  const id = newUserModelId()
  const r2Key = userModelR2Key(sha256)
  const inserted = await reserveUserModelRow(deps, {
    id,
    userId,
    kind,
    sha256,
    sizeBytes,
    filename,
    limitBytes,
    planType,
    fields: {
      ...editable,
      name: editable.name,
      thumbnailUrl,
      sampleImageUrls: samples.length > 0 ? samples : (foundImages?.sampleImageUrls ?? samples),
    },
    source: found?.source ?? manualSource ?? undefined,
    isImport: false,
    isOriginal: found?.source ? null : authorship.isOriginal === true ? true : manualSource ? false : null,
    isPrivate: input.isPrivate === true,
    minRating: found?.ratingFloor ? { rating: found.ratingFloor, reason: "civitai" } : null,
  })
  if (inserted === "READY") {
    return {
      modelId: id,
      status: "READY" as const,
      deduplicated: true,
      uploadId: null,
      partSize: USER_MODEL_PART_SIZE,
      partCount: 0,
      model: toUserModel((await getRow(deps.db, id))!),
    }
  }
  let uploadId: string
  try {
    const upload = await deps.bucket.createMultipartUpload(r2Key, {
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: { sha256, kind },
    })
    uploadId = upload.uploadId
  } catch (e) {
    await deps.db.execute("UPDATE user_models SET status = 'DELETED', updated_at = $2 WHERE id = $1", [id, deps.now])
    throw e
  }
  await deps.db.execute("UPDATE user_models SET upload_id = $2, updated_at = $3 WHERE id = $1", [id, uploadId, deps.now])
  return {
    modelId: id,
    status: "UPLOADING" as const,
    deduplicated: false,
    uploadId,
    partSize: USER_MODEL_PART_SIZE,
    partCount: userModelPartCount(sizeBytes),
    model: null,
  }
}

export const markDeleted = (db: Db, id: string, now: number) =>
  db.execute("UPDATE user_models SET status = 'DELETED', upload_id = NULL, updated_at = $2 WHERE id = $1", [id, now])

const uploadingRow = async (deps: UserModelDeps, modelId: string, userId?: string | null) => {
  const row = await requireRow(deps.db, modelId, { userId, statuses: ["UPLOADING"] })
  if (!row.upload_id) throw new UserModelError(409, "INVALID_STATUS", "アップロードが開始されていません")
  return row
}

// パートの本文をそのまま R2 の uploadPart に流す。最初のパートは safetensors のヘッダーを検証しながら流す
export const uploadUserModelPart = async (
  deps: UserModelDeps,
  input: { modelId: string; partNumber: number; userId?: string | null; contentLength: number | null; body: ReadableStream<Uint8Array> | null },
) => {
  const row = await uploadingRow(deps, input.modelId, input.userId)
  const size = Number(row.size_bytes)
  const partCount = userModelPartCount(size)
  if (!Number.isInteger(input.partNumber) || input.partNumber < 1 || input.partNumber > partCount) {
    throw bad("INVALID_PART", `partNumber は 1〜${partCount} です`)
  }
  const expected = userModelPartLength(size, input.partNumber)
  if (input.contentLength === null) {
    throw new UserModelError(411, "LENGTH_REQUIRED", "Content-Length が必要です")
  }
  if (input.contentLength !== expected || !input.body) {
    throw bad("INVALID_PART_SIZE", `パート ${input.partNumber} は ${expected} バイトです`)
  }
  let stream: ReadableStream<Uint8Array> = input.body
  let validationError: UserModelError | null = null
  let detected: UserModelBaseModel | null = null
  if (input.partNumber === 1) {
    stream = stream.pipeThrough(
      createSafetensorsValidator(
        size,
        row.kind,
        (e) => {
          validationError = e
        },
        { baseModel: row.base_model, onDetected: (baseModel) => (detected = baseModel) },
      ),
    )
    // R2 は長さの分かる stream しか受け付けない
    if (typeof FixedLengthStream !== "undefined") {
      stream = stream.pipeThrough(new FixedLengthStream(expected))
    }
  }
  try {
    const part = await deps.bucket.resumeMultipartUpload(row.r2_key, row.upload_id!).uploadPart(input.partNumber, stream)
    // 登録が「その他」でも、中身から系統が分かれば直す（Anima などを「その他」のまま残さない）
    await adoptDetectedBaseModel(deps.db, row, detected, deps.now)
    return { partNumber: part.partNumber, etag: part.etag }
  } catch (e) {
    if (validationError) {
      // 不正なファイルはやり直しても通らないので破棄して枠を空ける
      await abortQuietly(deps.bucket, row.r2_key, row.upload_id)
      await markDeleted(deps.db, row.id, deps.now)
      throw validationError
    }
    throw e
  }
}

export const completeUserModelUpload = async (
  deps: UserModelDeps,
  input: { modelId: string; userId?: string | null; parts: unknown },
) => {
  const row = await uploadingRow(deps, input.modelId, input.userId)
  const size = Number(row.size_bytes)
  const partCount = userModelPartCount(size)
  if (!Array.isArray(input.parts)) throw bad("INVALID_PARTS", "parts が必要です")
  const parts = (input.parts as Array<{ partNumber?: unknown; etag?: unknown }>)
    .map((p) => ({ partNumber: Number(p?.partNumber), etag: String(p?.etag ?? "") }))
    .sort((a, b) => a.partNumber - b.partNumber)
  if (parts.length !== partCount || parts.some((p, i) => p.partNumber !== i + 1 || !p.etag)) {
    throw bad("INVALID_PARTS", `parts は 1〜${partCount} のすべてのパートが必要です`)
  }
  const object = await deps.bucket.resumeMultipartUpload(row.r2_key, row.upload_id!).complete(parts)
  if (object.size !== size) {
    await deps.bucket.delete(row.r2_key)
    await markDeleted(deps.db, row.id, deps.now)
    throw bad("SIZE_MISMATCH", "アップロードされたファイルのサイズが一致しません")
  }
  const updated = await deps.db.queryOne<UserModelRow>(
    `UPDATE user_models SET status = 'READY', upload_id = NULL, updated_at = $2
      WHERE id = $1 AND status = 'UPLOADING' RETURNING *`,
    [row.id, deps.now],
  )
  if (!updated) throw new UserModelError(409, "INVALID_STATUS", "アップロードはすでに完了または中止されています")
  return toUserModel(updated)
}

export const abortUserModelUpload = async (deps: UserModelDeps, input: { modelId: string; userId?: string | null }) => {
  const row = await uploadingRow(deps, input.modelId, input.userId)
  await abortQuietly(deps.bucket, row.r2_key, row.upload_id)
  await markDeleted(deps.db, row.id, deps.now)
  return { modelId: row.id, status: "DELETED" as const }
}
