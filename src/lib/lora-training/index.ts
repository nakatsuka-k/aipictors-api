// @ts-nocheck -- 他の lib と同じく Db の戻り値は緩く扱う
// サイトで LoRA を学習する（有料プランの人だけ。1 回 450 コイン（定価 500 コインの 10% 引き）、失敗したら返す）。
// 毎月（JST の暦月）の無料枠: ライト 1 回・スタンダード 2 回・プレミアム 2 回。枠があれば先に使い、コインは使わない（coin_cost = 0 の行）。
// 依頼は lora_training_jobs に入り、1 日 4 回（JST 3/9/15/21 時）のまとめ学習で順に学習する。
// Pod の作成・削除は aipictors-cron の cron-lora-training。Pod は /internal/lora-training/pod/* に使い捨ての合言葉で次の依頼を聞き、
// 出来た LoRA を「みんなのモデル」のアップロード（lib/user-models/upload.ts）で本人のモデルとして登録する。
import { consumeCoins, grantCoins } from "../coins"
import { jstDateKey, resolveCoinPlanType } from "../daily-coins"
import { toHex } from "../auth"

export const LORA_TRAINING_KINDS = ["CHARACTER", "OUTFIT", "STYLE"] as const
export const LORA_TRAINING_COIN_COST = 500
/** 有料プランは 10% 引き */
export const LORA_TRAINING_PAID_PLAN_COIN_COST = 450
/** そのプランが払うコイン（学習できるのは有料プランだけなので、有料は 450。無料プランの値は定価の表示用） */
export const loraTrainingCoinCostFor = (planType: string) =>
  planType === "FREE" ? LORA_TRAINING_COIN_COST : LORA_TRAINING_PAID_PLAN_COIN_COST
/** 毎月の無料枠（回）。失敗・却下・取り消しの分は枠に戻る */
export const LORA_TRAINING_FREE_SLOTS_BY_PLAN: Record<string, number> = { FREE: 0, LITE: 1, STANDARD: 2, PREMIUM: 2 }
export const LORA_TRAINING_USER_DAILY_LIMIT = 2
export const LORA_TRAINING_SITE_DAILY_LIMIT = 40
export const LORA_TRAINING_MIN_IMAGES = 15
export const LORA_TRAINING_MAX_IMAGES = 50
/** まとめ学習の時刻（JST の時） */
export const LORA_TRAINING_RUN_HOURS_JST = [3, 9, 15, 21]
/** 1 件の学習の目安（分）。待ちの表示に使う */
export const LORA_TRAINING_MINUTES_PER_JOB = 25
/** 1 回のまとめ学習の上限（この時間を過ぎたら新しい依頼を渡さない） */
export const LORA_TRAINING_BATCH_HOURS = 6
/** Pod が落ちたなどで学習が途中で止まった依頼は、この回数まで次のまとめ学習でやり直す */
export const LORA_TRAINING_MAX_ATTEMPTS = 2
/** 学習のベース（R2 aipictors-official-models のキー）。サイトでいちばん使われている Illustrious / NoobAI 系の SDXL */
export const LORA_TRAINING_BASE_MODEL = "stable-diffusion-webui-reForge/models/Stable-diffusion/oneObsession_15Noobai.safetensors"
export const LORA_TRAINING_BASE_MODEL_LABEL = "NOOBAI"

const ACTIVE_STATUSES = ["CHECKING", "QUEUED", "TRAINING", "DONE"]

export class LoraTrainingError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 429 | 500, readonly code: string, message: string) {
    super(message)
  }
}

const bad = (code: string, message: string) => new LoraTrainingError(400, code, message)

export type LoraTrainingEnv = {
  LORA_TRAINING_ENABLED?: string
  /** 空でなければ、この利用者（カンマ区切りの userId）だけが使える（公開前の確認用） */
  LORA_TRAINING_USER_IDS?: string
  /** 運営のテスト用アカウント（カンマ区切りの userId）。有料プランでなくても申し込める */
  LORA_TRAINING_TEST_USER_IDS?: string
  /** "1" で毎月の無料枠を止める（全員コインで払う） */
  LORA_TRAINING_FREE_SLOTS_OFF?: string
}

const idList = (value: string | undefined) => (value ?? "").split(",").map((s) => s.trim()).filter(Boolean)

/** 有料プランか、運営のテスト用アカウントなら使える */
const isEligible = (env: LoraTrainingEnv, userId: string, planType: string) =>
  planType !== "FREE" || idList(env.LORA_TRAINING_TEST_USER_IDS).includes(userId)

/** 使えるか（機能のスイッチと、公開前の利用者の絞り込み） */
export const loraTrainingAccess = (env: LoraTrainingEnv, userId: string) => {
  if (env.LORA_TRAINING_ENABLED !== "1") return { enabled: false, allowed: false }
  const allow = idList(env.LORA_TRAINING_USER_IDS)
  return { enabled: true, allowed: allow.length === 0 || allow.includes(userId) }
}

const JST = 9 * 3600

/** JST の今日の 0 時（UNIX 秒） */
export const jstDayStart = (now: number) => Math.floor((now + JST) / 86400) * 86400 - JST

/** JST の今月 1 日の 0 時（UNIX 秒） */
export const jstMonthStart = (now: number) => {
  const d = new Date((now + JST) * 1000)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000 - JST
}

const freeSlotsFor = (env: LoraTrainingEnv, planType: string) =>
  env.LORA_TRAINING_FREE_SLOTS_OFF === "1" ? 0 : LORA_TRAINING_FREE_SLOTS_BY_PLAN[planType] ?? 0

const freeUsedSql = `SELECT COUNT(*) AS n FROM lora_training_jobs
   WHERE user_id = $1 AND created_at >= $2 AND coin_cost = 0 AND status IN ('CHECKING','QUEUED','TRAINING','DONE')`

/** 次のまとめ学習の時刻（UNIX 秒）。ちょうどその時刻なら次の回 */
export const nextLoraTrainingRunAt = (now: number) => {
  const dayStart = jstDayStart(now)
  for (let day = 0; day < 2; day++) {
    for (const hour of LORA_TRAINING_RUN_HOURS_JST) {
      const at = dayStart + day * 86400 + hour * 3600
      if (at > now) return at
    }
  }
  return dayStart + 86400 + LORA_TRAINING_RUN_HOURS_JST[0] * 3600
}

/** 1 回のまとめ学習で学習できる件数の目安 */
export const jobsPerBatch = () => Math.max(1, Math.floor((LORA_TRAINING_BATCH_HOURS * 60) / LORA_TRAINING_MINUTES_PER_JOB))

/** 待ちの順番（1 始まり）から、学習が始まる回の時刻の目安 */
export const estimateStartAt = (position: number, now: number, runningBatch: boolean) => {
  const perBatch = jobsPerBatch()
  // まとめ学習中なら、今の回に入るぶんはすぐ
  let index = Math.floor((position - 1) / perBatch)
  if (runningBatch) {
    if (index === 0) return now
    index -= 1
  }
  let at = nextLoraTrainingRunAt(now)
  for (let i = 0; i < index; i++) at = nextLoraTrainingRunAt(at)
  return at + ((position - 1) % perBatch) * LORA_TRAINING_MINUTES_PER_JOB * 60
}

const ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"
export const newLoraTrainingId = (length = 12) => {
  let id = ""
  while (id.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < 252 && id.length < length) id += ID_ALPHABET[b % 36]
    }
  }
  return id
}

export const sha256Hex = async (text: string) =>
  toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))))

// ---- 入力 ----

/** 画像の置き場（公開の画像アップローダー）の URL だけ受け付ける */
const IMAGE_HOST = /^https:\/\/([a-z0-9-]+\.)*aipictors\.(com|workers\.dev)\//i

export const parseCreateInput = (input: Record<string, unknown>) => {
  const kind = typeof input.kind === "string" ? input.kind.toUpperCase() : ""
  if (!LORA_TRAINING_KINDS.includes(kind as any)) throw bad("INVALID_KIND", "種類（キャラ / 服装 / 画風）を選んでください")
  const modelName = typeof input.modelName === "string" ? input.modelName.trim() : ""
  if (modelName.length === 0 || modelName.length > 100) throw bad("INVALID_NAME", "モデル名は 1〜100 文字で入力してください")
  const triggerWord = typeof input.triggerWord === "string" ? input.triggerWord.trim() : ""
  // プロンプトに書くので、英小文字・数字・_ と - だけ（他のタグと混ざらないように）
  if (!/^[a-z0-9][a-z0-9_-]{2,39}$/.test(triggerWord)) {
    throw bad("INVALID_TRIGGER", "トリガーワードは英小文字・数字・_・- の 3〜40 文字で入力してください（例: my_chara）")
  }
  const description = typeof input.description === "string" ? input.description.trim().slice(0, 2000) : ""
  const urls = Array.isArray(input.imageUrls) ? input.imageUrls.filter((u) => typeof u === "string") : []
  const unique = [...new Set(urls as string[])]
  if (unique.some((u) => u.length > 1000 || !IMAGE_HOST.test(u))) throw bad("INVALID_IMAGE", "画像はこの画面からアップロードしてください")
  if (unique.length < LORA_TRAINING_MIN_IMAGES || unique.length > LORA_TRAINING_MAX_IMAGES) {
    throw bad("IMAGE_COUNT", `画像は ${LORA_TRAINING_MIN_IMAGES}〜${LORA_TRAINING_MAX_IMAGES} 枚にしてください（いま ${unique.length} 枚）`)
  }
  if (input.consent !== true) throw bad("CONSENT_REQUIRED", "学習のルールへの同意が必要です")
  // 公開範囲。既定は公開。非公開（true）は本人だけが生成に使える。公開にしたあとは非公開に戻せない
  if (input.isPrivate !== undefined && input.isPrivate !== null && typeof input.isPrivate !== "boolean") {
    throw bad("INVALID_VISIBILITY", "公開範囲の指定が正しくありません")
  }
  return { kind, modelName, triggerWord, description, imageUrls: unique, isPrivate: input.isPrivate === true }
}

// ---- 表示 ----

export const toLoraTrainingJob = (row) => {
  let moderation = null
  try {
    moderation = row.moderation ? JSON.parse(row.moderation) : null
  } catch {}
  return {
    id: row.id,
    status: row.status,
    kind: row.kind,
    modelName: row.model_name,
    triggerWord: row.trigger_word,
    description: row.description,
    imageCount: Number(row.image_count),
    thumbnailUrl: (() => {
      try {
        return JSON.parse(row.image_urls)[0] ?? null
      } catch {
        return null
      }
    })(),
    rating: row.rating,
    coinCost: Number(row.coin_cost),
    refunded: row.refunded_at !== null && row.refunded_at !== undefined,
    phase: row.phase ?? null,
    modelId: row.model_id ?? null,
    isPrivate: Number(row.is_private ?? 0) === 1,
    error: row.error ?? null,
    rejectReason: moderation?.rejectReason ?? null,
    trainSeconds: row.train_seconds === null || row.train_seconds === undefined ? null : Number(row.train_seconds),
    createdAt: Number(row.created_at),
    startedAt: row.started_at ? Number(row.started_at) : null,
    finishedAt: row.finished_at ? Number(row.finished_at) : null,
  }
}

const countsSql = `SELECT
    (SELECT COUNT(*) FROM lora_training_jobs WHERE user_id = $1 AND created_at >= $2 AND status IN ('CHECKING','QUEUED','TRAINING','DONE')) AS user_today,
    (SELECT COUNT(*) FROM lora_training_jobs WHERE created_at >= $2 AND status IN ('CHECKING','QUEUED','TRAINING','DONE')) AS site_today`

/** 画面の表示: 使えるか・料金・今日の残り・次の学習時刻・自分の依頼（待ちの順番つき） */
export const getLoraTrainingInfo = async (deps: { db; env: LoraTrainingEnv; now: number }, userId: string) => {
  const { db, now, env } = deps
  const access = loraTrainingAccess(env, userId)
  const dayStart = jstDayStart(now)
  const [planType, counts, freeUsed, jobs, queue, running] = await Promise.all([
    resolveCoinPlanType(db, userId, null, now),
    db.queryOne(countsSql, [userId, dayStart]),
    db.queryOne(freeUsedSql, [userId, jstMonthStart(now)]),
    db.query("SELECT * FROM lora_training_jobs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20", [userId]),
    db.query("SELECT id, user_id FROM lora_training_jobs WHERE status IN ('QUEUED','CHECKING') ORDER BY created_at, id LIMIT 500"),
    db.queryOne("SELECT id FROM lora_training_batches WHERE status IN ('STARTING','RUNNING') LIMIT 1"),
  ])
  const positions = new Map(queue.map((row, i) => [row.id, i + 1]))
  return {
    enabled: access.enabled,
    allowed: access.allowed,
    planType,
    eligible: isEligible(env, userId, planType),
    coinCost: loraTrainingCoinCostFor(planType),
    baseCoinCost: LORA_TRAINING_COIN_COST,
    freeSlotsPerMonth: freeSlotsFor(env, planType),
    freeSlotsUsed: Number(freeUsed?.n ?? 0),
    freeSlotsLeft: Math.max(0, freeSlotsFor(env, planType) - Number(freeUsed?.n ?? 0)),
    minImages: LORA_TRAINING_MIN_IMAGES,
    maxImages: LORA_TRAINING_MAX_IMAGES,
    userDailyLimit: LORA_TRAINING_USER_DAILY_LIMIT,
    userUsedToday: Number(counts?.user_today ?? 0),
    siteDailyLimit: LORA_TRAINING_SITE_DAILY_LIMIT,
    siteUsedToday: Number(counts?.site_today ?? 0),
    runHoursJst: LORA_TRAINING_RUN_HOURS_JST,
    nextRunAt: nextLoraTrainingRunAt(now),
    batchRunning: Boolean(running),
    queueLength: queue.length,
    jobs: jobs.map((row) => {
      const job = toLoraTrainingJob(row)
      const position = positions.get(row.id) ?? null
      return { ...job, queuePosition: position, estimatedStartAt: position ? estimateStartAt(position, now, Boolean(running)) : null }
    }),
  }
}

// ---- コイン ----

/** 返却（同じ依頼は 1 回だけ）。フリーコインの分は 7 日有効で返す（当日の 24:00 で消えないように） */
export const refundLoraTraining = async (db, jobId: string, now: number, reason: string) => {
  const row = await db.queryOne(
    `UPDATE lora_training_jobs SET refunded_at = $2, updated_at = $2 WHERE id = $1 AND refunded_at IS NULL RETURNING user_id, free_spent, premium_spent`,
    [jobId, now],
  )
  if (!row) return false
  const free = Number(row.free_spent ?? 0)
  const premium = Number(row.premium_spent ?? 0)
  if (premium > 0) {
    await grantCoins({ db, userId: row.user_id, freeCoins: 0, premiumCoins: premium, kind: "GRANT", reason: `LoRA学習の返却（${reason}）`, source: "lora_training_refund", now })
  }
  if (free > 0) {
    await grantCoins({
      db, userId: row.user_id, freeCoins: free, premiumCoins: 0, kind: "GRANT", reason: `LoRA学習の返却（${reason}）`, source: "lora_training_refund", now,
      expiresAt: now + 7 * 86400,
    })
  }
  return true
}

// ---- 申し込み・取り消し ----

export const createLoraTrainingJob = async (deps: { db; env: LoraTrainingEnv; now: number }, userId: string, input: Record<string, unknown>) => {
  const { db, env, now } = deps
  const access = loraTrainingAccess(env, userId)
  if (!access.enabled || !access.allowed) throw new LoraTrainingError(403, "DISABLED", "LoRA の学習はいま受け付けていません")
  const fields = parseCreateInput(input)
  const planType = await resolveCoinPlanType(db, userId, null, now)
  if (!isEligible(env, userId, planType)) throw new LoraTrainingError(403, "PLAN_REQUIRED", "LoRA の学習は有料プランの方だけ使えます")
  const dayStart = jstDayStart(now)
  const counts = await db.queryOne(countsSql, [userId, dayStart])
  if (Number(counts?.user_today ?? 0) >= LORA_TRAINING_USER_DAILY_LIMIT) {
    throw new LoraTrainingError(429, "USER_DAILY_LIMIT", `LoRA の学習は 1 日 ${LORA_TRAINING_USER_DAILY_LIMIT} 回までです。明日またお試しください`)
  }
  if (Number(counts?.site_today ?? 0) >= LORA_TRAINING_SITE_DAILY_LIMIT) {
    throw new LoraTrainingError(429, "SITE_DAILY_LIMIT", "今日の受付は上限に達しました。明日またお試しください")
  }
  // 今月の無料枠が残っていれば先に使う（コインは使わない）
  const monthStart = jstMonthStart(now)
  const freeSlots = freeSlotsFor(env, planType)
  const freeUsed = Number((await db.queryOne(freeUsedSql, [userId, monthStart]))?.n ?? 0)
  const useFree = freeUsed < freeSlots
  const price = loraTrainingCoinCostFor(planType)
  const coinCost = useFree ? 0 : price
  const paid = useFree
    ? { ok: true, freeSpent: 0, premiumSpent: 0 }
    : await consumeCoins({ db, userId, amount: price, reason: "LoRA学習", source: "lora_training" })
  if (!paid.ok) {
    throw new LoraTrainingError(409, "INSUFFICIENT_COINS", `コインが足りません（${price} コイン必要です）`)
  }
  const id = newLoraTrainingId()
  // 上限の確認と追加を 1 文で（同時に申し込まれても超えないように）
  const inserted = await db.query(
    `INSERT INTO lora_training_jobs(id, user_id, status, kind, model_name, trigger_word, description, image_urls, image_count,
       base_model, coin_cost, free_spent, premium_spent, consent_at, created_at, updated_at, is_private)
     SELECT $1, $2, 'CHECKING', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13, $13, $17
      WHERE (SELECT COUNT(*) FROM lora_training_jobs WHERE user_id = $2 AND created_at >= $14 AND status IN ('CHECKING','QUEUED','TRAINING','DONE')) < $15
        AND (SELECT COUNT(*) FROM lora_training_jobs WHERE created_at >= $14 AND status IN ('CHECKING','QUEUED','TRAINING','DONE')) < $16
        AND ($10 > 0 OR (SELECT COUNT(*) FROM lora_training_jobs WHERE user_id = $2 AND created_at >= $18 AND coin_cost = 0
                           AND status IN ('CHECKING','QUEUED','TRAINING','DONE')) < $19)
     RETURNING id`,
    [
      id, userId, fields.kind, fields.modelName, fields.triggerWord, fields.description, JSON.stringify(fields.imageUrls),
      fields.imageUrls.length, LORA_TRAINING_BASE_MODEL, coinCost, Number(paid.freeSpent ?? 0), Number(paid.premiumSpent ?? 0),
      now, dayStart, LORA_TRAINING_USER_DAILY_LIMIT, LORA_TRAINING_SITE_DAILY_LIMIT, fields.isPrivate ? 1 : 0, monthStart, freeSlots,
    ],
  )
  if (inserted.length === 0 && useFree) {
    // 同時に申し込まれて無料枠か上限を超えた（コインは使っていない）
    throw new LoraTrainingError(429, "DAILY_LIMIT", "受付が重なりました。少し待ってからもう一度お試しください")
  }
  if (inserted.length === 0) {
    // 先にコインを使ったので返す（行が無いので直接）
    await grantCoins({ db, userId, freeCoins: 0, premiumCoins: Number(paid.premiumSpent ?? 0), kind: "GRANT", reason: "LoRA学習の返却（受付の上限）", source: "lora_training_refund", now })
    if (Number(paid.freeSpent ?? 0) > 0) {
      await grantCoins({ db, userId, freeCoins: Number(paid.freeSpent), premiumCoins: 0, kind: "GRANT", reason: "LoRA学習の返却（受付の上限）", source: "lora_training_refund", now, expiresAt: now + 7 * 86400 })
    }
    throw new LoraTrainingError(429, "DAILY_LIMIT", "今日の受付は上限に達しました。明日またお試しください")
  }
  return toLoraTrainingJob(await db.queryOne("SELECT * FROM lora_training_jobs WHERE id = $1", [id]))
}

export const cancelLoraTrainingJob = async (deps: { db; now: number }, userId: string, jobId: string) => {
  const row = await deps.db.queryOne(
    `UPDATE lora_training_jobs SET status = 'CANCELED', finished_at = $3, updated_at = $3
      WHERE id = $1 AND user_id = $2 AND status IN ('CHECKING','QUEUED') RETURNING id`,
    [jobId, userId, deps.now],
  )
  if (!row) throw new LoraTrainingError(409, "NOT_CANCELABLE", "学習が始まった依頼は取り消せません")
  await refundLoraTraining(deps.db, jobId, deps.now, "取り消し")
  return toLoraTrainingJob(await deps.db.queryOne("SELECT * FROM lora_training_jobs WHERE id = $1", [jobId]))
}

// ---- 画像の確認（既存の image-tagger。5 分ごとの cron で CHECKING → QUEUED / REJECTED） ----

export type TaggerImage = { url: string; level?: string; scores?: Record<string, number>; error?: string }
export type Classify = (urls: string[]) => Promise<{ images: TaggerImage[] }>

const SEVERITY = { G: 0, R15: 1, R18: 2, R18G: 3 }

/** 判定の結果から、学習してよいかと年齢区分を決める */
export const judgeTrainingImages = (images: TaggerImage[]) => {
  const judged = images.filter((image) => !image.error && image.level)
  if (judged.length < Math.min(LORA_TRAINING_MIN_IMAGES, images.length) || judged.length === 0) {
    return { ok: false, rejectReason: "画像を確認できませんでした（画像を変えてもう一度お試しください）", rating: "G" }
  }
  let rating = "G"
  for (const image of judged) if (SEVERITY[image.level] > SEVERITY[rating]) rating = image.level
  const childSexual = judged.some((image) => SEVERITY[image.level] >= 2 && (image.scores?.child ?? 0) >= 0.5)
  if (childSexual) return { ok: false, rejectReason: "子どもに見える人物の性的な画像は学習できません", rating }
  if (rating === "R18G") return { ok: false, rejectReason: "グロテスクな表現（R-18G）の画像は学習できません", rating }
  const realistic = judged.filter((image) => (image.scores?.realistic ?? 0) >= 0.7).length
  if (realistic / judged.length >= 0.3) {
    return { ok: false, rejectReason: "写真・実写風の画像は学習できません（実在の人物を学習させることはできません）", rating }
  }
  return { ok: true, rejectReason: null, rating }
}

export const checkPendingLoraTrainingJobs = async (deps: { db; now: number; classify: Classify | null; activity }, limit = 3) => {
  const { db, now } = deps
  if (!deps.classify) return { checked: 0 }
  const rows = await db.query("SELECT * FROM lora_training_jobs WHERE status = 'CHECKING' ORDER BY created_at LIMIT $1", [limit])
  let checked = 0
  for (const row of rows) {
    const urls = JSON.parse(row.image_urls)
    const images: TaggerImage[] = []
    try {
      // 判定サーバーは 1 回 20 枚まで
      for (let i = 0; i < urls.length; i += 20) {
        const result = await deps.classify(urls.slice(i, i + 20))
        images.push(...(result.images ?? []))
      }
    } catch (error) {
      console.warn(JSON.stringify({ event: "lora_training.classify_failed", jobId: row.id, error: String(error) }))
      continue
    }
    const verdict = judgeTrainingImages(images)
    const moderation = JSON.stringify({
      rejectReason: verdict.rejectReason,
      rating: verdict.rating,
      images: images.map((image) => ({ level: image.level ?? null, child: image.scores?.child ?? null, realistic: image.scores?.realistic ?? null, error: image.error ?? null })),
    })
    if (verdict.ok) {
      await db.execute(
        "UPDATE lora_training_jobs SET status = 'QUEUED', rating = $2, moderation = $3, updated_at = $4 WHERE id = $1 AND status = 'CHECKING'",
        [row.id, verdict.rating === "R18G" ? "R18" : verdict.rating, moderation, now],
      )
    } else {
      const updated = await db.queryOne(
        "UPDATE lora_training_jobs SET status = 'REJECTED', rating = $2, moderation = $3, error = $4, finished_at = $5, updated_at = $5 WHERE id = $1 AND status = 'CHECKING' RETURNING id",
        [row.id, verdict.rating, moderation, verdict.rejectReason, now],
      )
      if (updated) {
        await refundLoraTraining(db, row.id, now, "画像の確認")
        await notifyUser(deps.activity, row.user_id, `LoRA「${truncate(row.model_name, 40)}」の学習は受け付けられませんでした（${verdict.rejectReason}）。コインは返却しました。/models/train`, now)
      }
    }
    checked++
  }
  return { checked }
}

// ---- お知らせ ----

const truncate = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

const jstWall = (nowSec: number) => new Date((nowSec + JST) * 1000).toISOString().replace("T", " ").slice(0, 19)

/**
 * 通知（notifyType 6 = 有料リクエストと同じ種別。「すべて」の一覧とベルの数字に入る。
 * notifyType 0・workId 0 だと「コイン」タブにしか出ない）。commentId は 0（依頼ではない）。画面は文末の /models/... を開く
 */
export const notifyUser = async (activity, userId: string, message: string, nowSec: number) => {
  if (!activity) return
  const id = Number.parseInt(userId, 10)
  if (!Number.isFinite(id) || id <= 0) return
  try {
    await activity
      .prepare(
        `INSERT INTO notifications (userId, workId, comment, stampId, ownerUserId, notifyInnerCount, notifyType, notifyTime, commentId)
         VALUES (?1, 0, ?2, -1, -1, 0, 6, ?3, 0)`,
      )
      .bind(id, message, jstWall(nowSec))
      .run()
  } catch (error) {
    console.warn(JSON.stringify({ event: "lora_training.notify_failed", userId, error: String(error) }))
  }
}

export { jstDateKey }
