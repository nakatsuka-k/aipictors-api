// ベースモデルが「その他」のまま残っているモデルを、系統の一覧（base-models.ts）で分類し直す。
// 新しい系統を足したあと、運営が POST /internal/user-models/base-models/reclassify を呼べば既存の分を直せる
import {
  baseModelSupportsKind,
  detectBaseModel,
  mapCivitaiBaseModel,
  type UserModelBaseModel,
} from "./base-models"
import type { Db, ModelBucket, UserModelKind } from "./common"

// ヘッダー（先頭 8 バイトのヘッダー長 + ヘッダー JSON）の読む上限
const MAX_HEADER_BYTES = 8 * 1024 * 1024

/** 作成中・削除済みでない「その他」のモデルで、まだ中身を見ていないものの行 */
type OtherRow = {
  id: string
  kind: UserModelKind
  name: string
  r2_key: string
  source_base_model: string | null
}

/** R2 のファイルの先頭からヘッダーだけ読む（本体は読まない） */
export const readSafetensorsInfoFromBucket = async (bucket: ModelBucket, r2Key: string) => {
  const head = await bucket.get(r2Key, { range: { offset: 0, length: 8 } })
  if (!head) return null
  const lengthBytes = new Uint8Array(await head.arrayBuffer())
  if (lengthBytes.length < 8) return null
  const headerLength = Number(new DataView(lengthBytes.buffer, lengthBytes.byteOffset, 8).getBigUint64(0, true))
  if (!Number.isSafeInteger(headerLength) || headerLength <= 0 || headerLength > MAX_HEADER_BYTES) return null
  const body = await bucket.get(r2Key, { range: { offset: 8, length: headerLength } })
  if (!body) return null
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await body.arrayBuffer())) as Record<string, unknown>
    const { __metadata__, ...tensors } = parsed
    const metadata = __metadata__ && typeof __metadata__ === "object" && !Array.isArray(__metadata__) ? (__metadata__ as Record<string, unknown>) : {}
    return { keys: Object.keys(tensors), metadata }
  } catch {
    return null
  }
}

/**
 * 登録のときに系統が分からず「その他」になったモデルを、中身から分かった系統に直す（呼び出しは 1 件の登録の最中）。
 * 「その他」以外は触らない（登録した人が選んだものを上書きしない）
 */
export const adoptDetectedBaseModel = async (
  db: Db,
  row: { id: string; kind: UserModelKind; base_model: string },
  detected: UserModelBaseModel | null,
  now: number,
) => {
  if (!detected || row.base_model !== "OTHER" || detected === "OTHER" || !baseModelSupportsKind(detected, row.kind)) return false
  await db.execute("UPDATE user_models SET base_model = $2, updated_at = $3 WHERE id = $1 AND base_model = 'OTHER'", [
    row.id,
    detected,
    now,
  ])
  return true
}

export type ReclassifyResult = {
  id: string
  kind: UserModelKind
  name: string
  to: UserModelBaseModel | null
  via: "source" | "header" | null
  applied: boolean
}

export const reclassifyOtherUserModels = async (
  deps: { db: Db; bucket: ModelBucket; now: number },
  options: { limit: number; dryRun: boolean; id?: string | null },
) => {
  const limit = Math.min(Math.max(Math.trunc(options.limit) || 20, 1), 100)
  const rows = await deps.db.query<OtherRow>(
    `SELECT id, kind, name, r2_key, source_base_model FROM user_models
      WHERE base_model = 'OTHER' AND status IN ('READY', 'DISABLED') AND ($1 IS NULL OR id = $1)
      ORDER BY created_at DESC LIMIT $2`,
    [options.id ?? null, limit],
  )
  const results: ReclassifyResult[] = []
  for (const row of rows) {
    let to: UserModelBaseModel | null = null
    let via: ReclassifyResult["via"] = null
    const fromSource = mapCivitaiBaseModel(row.source_base_model)
    if (fromSource !== "OTHER") {
      to = fromSource
      via = "source"
    } else {
      const info = await readSafetensorsInfoFromBucket(deps.bucket, row.r2_key)
      const detected = info ? detectBaseModel(info, row.kind) : null
      if (detected) {
        to = detected
        via = "header"
      }
    }
    if (to && !baseModelSupportsKind(to, row.kind)) {
      to = null
      via = null
    }
    let applied = false
    if (to && !options.dryRun) {
      await deps.db.execute("UPDATE user_models SET base_model = $2, updated_at = $3 WHERE id = $1 AND base_model = 'OTHER'", [
        row.id,
        to,
        deps.now,
      ])
      applied = true
    }
    results.push({ id: row.id, kind: row.kind, name: row.name, to, via, applied })
  }
  return { dryRun: options.dryRun, checked: rows.length, changed: results.filter((r) => r.to).length, results }
}
