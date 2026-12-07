// みんなのモデルの年齢区分の自動の判定（5 分ごとの cron。運営が見なくても動く）
//
// まだ見ていないモデル・サムネイルや作例が変わったモデル・通報されたモデルについて、
// 名前とタグの語、Civitai の作例の区分、サムネイルと作例の画像（既存の image-tagger）を見て、
// 登録者が選んだ区分より厳しければ区分を上げ、その区分を下限として残す（lib/user-models/rating-guard.ts）。
// 画像の判定は作品の自動判定と同じコンテナ・同じしきい値（外部の有料 API は使わない）
import { fetchCivitaiRatingFloor, type ImportSourceDeps } from "./user-model-imports"
import type { Db } from "./user-models/common"
import {
  applyRatingFloor,
  isAdminRatingLocked,
  notifyRatingRaised,
  ratingCheckedKey,
  resolveRatingReports,
  stricterRating,
  textRatingFloor,
  toUserModelRating,
  type UserModelRating,
} from "./user-models/rating-guard"
import { parseJsonArray, type UserModelRow } from "./user-models/serialize"

type TaggerImage = { url: string; level?: string; needMosaic?: boolean; scores?: Record<string, number>; error?: string }
type Classify = (urls: string[]) => Promise<{ images?: TaggerImage[] }>

export type UserModelRatingCheckDeps = {
  db: Db
  now: number
  /** image-tagger（routes/lora-training.ts の taggerClassify）。無い環境では画像を見ない */
  classify: Classify | null
  /** 登録者へのお知らせ（aipictors-system の activity） */
  activity?: D1Database | null
  /** Civitai の API。無ければ Civitai の区分は見ない */
  source?: ImportSourceDeps | null
}

// 判定サーバーが読めるのはサイトの画像だけ（services/image-tagger の ALLOWED_HOSTS）。
// Civitai の画像（image.civitai.com）は取り込みのときに全年齢のものだけ選んでいるので見ない
const isCheckableImageUrl = (value: string) => {
  try {
    const { protocol, hostname } = new URL(value)
    return protocol === "https:" && (hostname === "aipictors.com" || hostname.endsWith(".aipictors.com"))
  } catch {
    return false
  }
}

// 判定サーバーは 1 回 20 枚まで
const MAX_IMAGES = 20

/** 画像の判定の結果から区分を決める（1 枚でも厳しいものがあればその区分。作品の自動判定と同じ） */
export const judgeUserModelImages = (images: TaggerImage[]) => {
  let level: UserModelRating | null = null
  for (const image of images) {
    const imageLevel = image.error ? null : toUserModelRating(image.level)
    if (imageLevel && imageLevel !== "G") level = stricterRating(level, imageLevel)
  }
  return {
    level,
    // 性器が写っているのにモザイクが無さそうな画像（自動では消さない。管理画面と記録で分かるようにする）
    needMosaic: images.some((image) => !image.error && image.needMosaic === true),
    failed: images.filter((image) => image.error).length,
  }
}

/**
 * preview: 何も書かずに、すべてのモデル（見終わったものも含む）がどう判定されるかを返す（しきい値を変えたときの確認用。offset で続きを見る）
 */
export const checkPendingUserModelRatings = async (
  deps: UserModelRatingCheckDeps,
  limit = 3,
  opts: { preview?: boolean; offset?: number } = {},
) => {
  const { db, now } = deps
  const preview = opts.preview === true
  const rows = await db.query<UserModelRow>(
    `SELECT * FROM user_models
      WHERE status IN ('READY', 'DISABLED')
        AND ($2 OR rating_checked_images IS NULL
             OR rating_checked_images <> (COALESCE(thumbnail_url, '') || char(10) || COALESCE(sample_image_urls, '[]')))
      ORDER BY created_at DESC, id DESC
      LIMIT $1 OFFSET $3`,
    [Math.max(1, Math.min(50, limit)), preview, preview ? Math.max(0, Math.floor(opts.offset ?? 0)) : 0],
  )
  let checked = 0
  let raised = 0
  const previews: Array<Record<string, unknown>> = []
  for (const row of rows) {
    const key = ratingCheckedKey(row)
    if (isAdminRatingLocked(row)) {
      if (!preview) await db.execute("UPDATE user_models SET rating_checked_images = $2 WHERE id = $1", [row.id, key])
      checked++
      continue
    }
    const textFloor = textRatingFloor({ name: row.name, tags: parseJsonArray(row.tags), triggerWords: row.trigger_words })
    let civitaiFloor: UserModelRating | null = null
    let civitaiError: string | null = null
    if (deps.source && row.source_url) {
      try {
        civitaiFloor = await fetchCivitaiRatingFloor(deps.source, row.source_url)
      } catch (error) {
        // Civitai に聞けなくても、語と画像の判定は進める
        civitaiError = String((error as Error)?.message ?? error).slice(0, 200)
      }
    }
    const urls = [...new Set([row.thumbnail_url ?? "", ...parseJsonArray(row.sample_image_urls)].filter(isCheckableImageUrl))].slice(0, MAX_IMAGES)
    let images: TaggerImage[] = []
    if (urls.length > 0 && deps.classify) {
      try {
        images = (await deps.classify(urls)).images ?? []
      } catch (error) {
        // 判定サーバーが動いていない。印を付けずに終えて、次の回にもう一度見る
        console.warn(JSON.stringify({ event: "user_models.rating_check.classify_failed", id: row.id, error: String(error) }))
        break
      }
    }
    const image = judgeUserModelImages(images)
    // 理由は、決め手になったもの（同じ区分なら Civitai → 画像 → 語の順）
    const candidates: Array<[UserModelRating | null, string]> = [
      [civitaiFloor, "civitai"],
      [image.level, "image"],
      [textFloor, "text"],
    ]
    const floor = candidates.reduce<UserModelRating | null>((acc, [value]) => stricterRating(acc, value), null)
    const reason = candidates.find(([value]) => value !== null && value === floor)?.[1] ?? "auto"
    if (preview) {
      previews.push({
        id: row.id,
        name: row.name,
        rating: row.rating,
        isPrivate: Number(row.is_private ?? 0) === 1,
        text: textFloor,
        civitai: civitaiFloor,
        civitaiError,
        image: image.level,
        needMosaic: image.needMosaic,
        images: images.map((item) => ({ level: item.level ?? null, scores: item.scores ?? null, error: item.error ?? null })),
        floor,
        reason: floor ? reason : null,
        wouldRaise: floor !== null && stricterRating(toUserModelRating(row.rating), floor) !== row.rating,
      })
      checked++
      continue
    }
    const result = floor ? await applyRatingFloor(db, row, floor, reason, now) : null
    await db.execute("UPDATE user_models SET rating_checked_images = $2, rating_check_result = $3 WHERE id = $1", [
      row.id,
      key,
      JSON.stringify({
        at: now,
        text: textFloor,
        civitai: civitaiFloor,
        civitaiError,
        image: image.level,
        needMosaic: image.needMosaic,
        images: images.map((item) => ({
          level: item.level ?? null,
          needMosaic: item.needMosaic ?? null,
          explicit: item.scores?.explicit ?? null,
          child: item.scores?.child ?? null,
          error: item.error ?? null,
        })),
        unchecked: urls.length > 0 && !deps.classify ? urls.length : 0,
      }),
    ])
    checked++
    if (image.needMosaic) console.log(JSON.stringify({ event: "user_models.rating_check.need_mosaic", id: row.id }))
    if (result?.raised) {
      raised++
      await resolveRatingReports(db, row.id, now)
      await notifyRatingRaised(deps.activity, { userId: row.user_id, modelId: row.id, name: row.name, to: result.to, nowSec: now })
    }
  }
  return preview ? { checked, raised, pending: rows.length - checked, previews } : { checked, raised, pending: rows.length - checked }
}
