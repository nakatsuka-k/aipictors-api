// 年齢区分の下限（自動判定と通報で決まる）。
// 登録者が全年齢で登録した R-18 のモデル（サムネイル・内容）が、全年齢の一覧にそのまま並ばないようにする。
// - 名前・タグ・トリガーワードの語（textRatingFloor）: 登録・編集のその場で見る
// - Civitai の作例の区分（civitaiRatingFloor）: 取り込み・アップロードのその場と、5 分ごとの確認で見る
// - サムネイル・作例の画像の判定（image-tagger。lib/user-model-rating-check.ts の 5 分ごとの確認）
// - 区分の通報（moderation.ts）
// 下限は user_models.min_rating に残り、登録者は編集でそれより下げられない。運営が決めた区分（min_rating_reason が admin）は自動では変えない
import { USER_MODEL_RATINGS } from "./common"
import type { Db } from "./common"
import type { UserModelRow } from "./serialize"

export type UserModelRating = (typeof USER_MODEL_RATINGS)[number]

const SEVERITY: Record<UserModelRating, number> = { G: 0, R15: 1, R18: 2, R18G: 3 }

export const toUserModelRating = (value: unknown): UserModelRating | null =>
  typeof value === "string" && (USER_MODEL_RATINGS as readonly string[]).includes(value) ? (value as UserModelRating) : null

/** 厳しい方の区分（どちらも無ければ null） */
export const stricterRating = (a: UserModelRating | null | undefined, b: UserModelRating | null | undefined): UserModelRating | null => {
  if (!a) return b ?? null
  if (!b) return a
  return SEVERITY[b] > SEVERITY[a] ? b : a
}

export const isStricterRating = (a: UserModelRating | null | undefined, than: UserModelRating | null | undefined) =>
  Boolean(a) && SEVERITY[a as UserModelRating] > (than ? SEVERITY[than] : -1)

// ---- 名前・タグ・トリガーワードの語 ----
// 取り違えると登録者に迷惑なので、性的な内容だとはっきり分かる語だけにする（sexy・bikini・下着などは入れない）
const R18_WORDS_LATIN =
  /\b(?:r-?18|sex|hentai|porn|nude|naked|nudity|nipples?|pussy|vagina|penis|cum|cumshot|creampie|blowjob|fellatio|handjob|footjob|titjob|paizuri|breast[ -]?sucking|anal|vaginal|masturbat\w*|orgasm|ahegao|bukkake|gangbang|rape|futanari|futa|deepthroat|uncensored|fingering)\b/i
// 「ピエロ」「挿入歌」「淫魔」（サキュバス）は別の意味なので除く
const R18_WORDS_JA =
  /(?:(?<!ピ)エロ|セックス|性行為|性交|乳首|全裸|フェラ|中出し|挿入(?!歌)|パイズリ|精液|射精|自慰|オナニー|性器|陰部|まんこ|ちんぽ|ちんこ|おちんちん|陵辱|凌辱|レイプ|輪姦|無修正|18禁|成人向け|アヘ顔|搾乳|ふたなり|潮吹き|愛液|種付け|孕ませ|淫(?!魔)|痴漢)/
const R18G_WORDS = /\b(?:guro|gore|ryona)\b|リョナ|猟奇|四肢切断|人体欠損|内臓/i

/** 名前・タグ・トリガーワードから分かる区分の下限（当てはまる語が無ければ null） */
export const textRatingFloor = (input: { name?: string | null; tags?: readonly string[] | null; triggerWords?: string | null }) => {
  // rating_explicit のような書き方も語の区切りで見られるように、_ は空白にする
  const text = [input.name ?? "", ...(input.tags ?? []), input.triggerWords ?? ""].join(" , ").replace(/_/g, " ")
  if (R18G_WORDS.test(text)) return "R18G" as const
  if (R18_WORDS_LATIN.test(text) || R18_WORDS_JA.test(text)) return "R18" as const
  return null
}

// ---- Civitai の区分 ----
// 画像ごとの nsfwLevel: 1 PG / 2 PG-13 / 4 R / 8 X / 16 XXX。モデルの nsfwLevel は作例の区分を足し合わせたビット。
// モデルの nsfw フラグは一般向けのチェックポイントにも付き、露骨な作例しかない LoRA に付いていないこともあるので使わない
type CivitaiRatingSource = {
  model: { nsfwLevel?: number | null }
  version: { nsfwLevel?: number | null; images?: Array<{ nsfwLevel?: number | null }> | null }
}

/** いちばん穏やかな作例でも R / X 以上のモデルは、そのモデル自体が R-15 / R-18 向け（当てはまらなければ null） */
export const civitaiRatingFloor = ({ model, version }: CivitaiRatingSource) => {
  const levels = (version.images ?? [])
    .map((image) => image.nsfwLevel)
    .filter((level): level is number => typeof level === "number" && level > 0)
  if (levels.length > 0) {
    const tamest = Math.min(...levels)
    return tamest >= 8 ? ("R18" as const) : tamest >= 4 ? ("R15" as const) : null
  }
  // 作例が無いときは足し合わせたビットで見る（PG・PG-13 が 1 枚も無いもの）
  const bits = version.nsfwLevel ?? model.nsfwLevel
  if (typeof bits !== "number" || bits <= 0 || (bits & 3) !== 0) return null
  return (bits & 24) !== 0 ? ("R18" as const) : (bits & 4) !== 0 ? ("R15" as const) : null
}

// ---- 下限の反映 ----

/** 運営が決めた区分か（自動の判定・通報では変えない） */
export const isAdminRatingLocked = (row: Pick<UserModelRow, "min_rating_reason">) => (row.min_rating_reason ?? "").startsWith("admin")

/** 判定を済ませた画像の印（サムネイル・作例が変わったら 5 分ごとの確認がもう一度見る） */
export const ratingCheckedKey = (row: Pick<UserModelRow, "thumbnail_url" | "sample_image_urls">) =>
  `${row.thumbnail_url ?? ""}\n${row.sample_image_urls ?? "[]"}`

export type RatingFloorResult = { raised: boolean; from: UserModelRating; to: UserModelRating }

/**
 * 区分の下限を入れる。今の区分より厳しければ区分も上げる（下げることはない）。
 * reason は "civitai" / "text" / "image" / "report: 2" など（管理画面で理由が分かるように残す）
 */
export const applyRatingFloor = async (
  db: Db,
  row: Pick<UserModelRow, "id" | "rating" | "min_rating" | "min_rating_reason">,
  floor: UserModelRating,
  reason: string,
  now: number,
): Promise<RatingFloorResult> => {
  const from = toUserModelRating(row.rating) ?? "G"
  if (isAdminRatingLocked(row)) return { raised: false, from, to: from }
  const currentFloor = toUserModelRating(row.min_rating)
  if (!isStricterRating(floor, currentFloor)) return { raised: false, from, to: from }
  const to = stricterRating(from, floor)!
  await db.execute(
    "UPDATE user_models SET rating = $2, min_rating = $3, min_rating_reason = $4, updated_at = $5 WHERE id = $1 AND status <> 'DELETED'",
    [row.id, to, floor, reason.slice(0, 200), now],
  )
  if (to !== from) console.log(JSON.stringify({ event: "user_models.rating_raised", id: row.id, from, to, reason }))
  return { raised: to !== from, from, to }
}

/** 区分を上げたら、区分の通報は解決済みにする（管理画面の一覧と、一覧から外す件数に残さない） */
export const resolveRatingReports = (db: Db, id: string, now: number) =>
  db.execute("UPDATE user_model_reports SET resolved_at = $2 WHERE model_id = $1 AND reason = 'WRONG_RATING' AND resolved_at IS NULL", [id, now])

const RATING_LABELS: Record<UserModelRating, string> = { G: "全年齢", R15: "R-15", R18: "R-18", R18G: "R-18G" }

export const userModelRatingLabel = (rating: UserModelRating) => RATING_LABELS[rating]

const truncate = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

const jstWall = (nowSec: number) => new Date((nowSec + 9 * 3600) * 1000).toISOString().replace("T", " ").slice(0, 19)

/**
 * 区分を上げたことを登録者に知らせる（通知の一覧に出る。notifyType 6 は LoRA の学習のお知らせと同じ種別で、文末の /models/... を開く）。
 * 通報で上げたときも、通報があったことは書かない（通報した人が分からないように）
 */
export const notifyRatingRaised = async (
  activity: D1Database | null | undefined,
  props: { userId: string; modelId: string; name: string; to: UserModelRating; nowSec: number },
) => {
  if (!activity) return
  const userId = Number.parseInt(props.userId, 10)
  if (!Number.isFinite(userId) || userId <= 0) return
  const message = `登録したモデル「${truncate(props.name, 40)}」の年齢区分を ${RATING_LABELS[props.to]} に変更しました（サムネイル・作例・内容の確認によるものです）。区分が合っていないと思われるときは、お問い合わせからご連絡ください。/models/u/${props.modelId}`
  try {
    await activity
      .prepare(
        `INSERT INTO notifications (userId, workId, comment, stampId, ownerUserId, notifyInnerCount, notifyType, notifyTime, commentId)
         VALUES (?1, 0, ?2, -1, -1, 0, 6, ?3, 0)`,
      )
      .bind(userId, message, jstWall(props.nowSec))
      .run()
  } catch (error) {
    console.warn(JSON.stringify({ event: "user_models.rating_notify_failed", id: props.modelId, error: String(error) }))
  }
}
