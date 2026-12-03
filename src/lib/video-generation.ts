// @ts-nocheck -- 他の lib と同じく Db の戻り値は緩く扱う
// 動画生成（設定は video-generation-config.ts、設計は ~/Documents/aipictors-video-2026-12-03/CONTRACT.md）。
// 依頼は GENLOG の video_generation_tasks に入り、aipictors-cron の video-lane（低優先）が画像の空き時間に作る。
// コイン（DB）と依頼（GENLOG）は別の D1。作成時に先にコインを引き、依頼が入らなければ返す。error / canceled の依頼は 1 回だけ返す。
import { consumeCoins, grantCoins } from "./coins"
import { resolveCoinPlanType } from "./daily-coins"
import {
  VIDEO_COSTS,
  VIDEO_DURATIONS,
  VIDEO_MAX_PENDING,
  VIDEO_MAX_PROMPT_LENGTH,
  VIDEO_PLAN_LIMITS,
  VIDEO_SIZES,
  videoCost,
  videoGenerationEnabled,
} from "./video-generation-config"

export class VideoGenerationError extends Error {
  constructor(readonly status: 400 | 402 | 403 | 404 | 409 | 429, readonly code: string, message: string) {
    super(message)
  }
}

const bad = (code: string, message: string) => new VideoGenerationError(400, code, message)

const JST = 9 * 3600
/** JST の今日の 0 時（UNIX 秒） */
export const jstDayStart = (now: number) => Math.floor((now + JST) / 86400) * 86400 - JST
/** D1 の created_at（UTC の文字列）と比べる形 */
export const toUtcText = (unix: number) => new Date(unix * 1000).toISOString().replace("T", " ").replace("Z", "")
// D1 の文字列（"YYYY-MM-DD HH:MM:SS.fff" の UTC）か、クライアントが変換した Date / ISO 文字列のどちらでも読む
const fromUtcText = (value: unknown) => {
  if (!value) return null
  const text = value instanceof Date ? value.toISOString() : String(value)
  const ms = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text.replace(" ", "T") : `${text.replace(" ", "T")}Z`)
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000)
}

const ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"
export const newVideoGenerationId = (length = 16) => {
  let id = ""
  while (id.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < 252 && id.length < length) id += ID_ALPHABET[b % 36]
    }
  }
  return id
}

/** 画像の置き場（公開の URL）だけ受け付ける。data: や内部アドレスは不可 */
const isPublicHttpsUrl = (value: string) => {
  try {
    const url = new URL(value)
    return url.protocol === "https:" && !/^(localhost|127\.|10\.|192\.168\.|\[)/i.test(url.hostname) && value.length <= 2000
  } catch {
    return false
  }
}

export const parseCreateInput = (input: Record<string, unknown>) => {
  const mode = input.mode === "i2v" || input.mode === "t2v" ? input.mode : null
  if (!mode) throw bad("INVALID_MODE", "モード（画像から / 文章から）を選んでください")
  const quality = input.quality === "normal" || input.quality === "pro" ? input.quality : null
  if (!quality) throw bad("INVALID_QUALITY", "画質を選んでください")
  const durationSec = Number(input.durationSec)
  if (!VIDEO_DURATIONS.includes(durationSec as any)) throw bad("INVALID_DURATION", "長さは 5 秒か 10 秒です")
  const width = Number(input.width)
  const height = Number(input.height)
  if (!VIDEO_SIZES[quality].some(([w, h]) => w === width && h === height)) throw bad("INVALID_SIZE", "サイズが正しくありません")
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : ""
  const negativePrompt = typeof input.negativePrompt === "string" ? input.negativePrompt.trim() : ""
  if (prompt.length > VIDEO_MAX_PROMPT_LENGTH || negativePrompt.length > VIDEO_MAX_PROMPT_LENGTH) {
    throw bad("PROMPT_TOO_LONG", `プロンプトは ${VIDEO_MAX_PROMPT_LENGTH} 文字までです`)
  }
  if (mode === "t2v" && prompt.length === 0) throw bad("PROMPT_REQUIRED", "プロンプトを入力してください")
  let seed: number | null = null
  if (input.seed !== undefined && input.seed !== null) {
    seed = Number(input.seed)
    if (!Number.isInteger(seed) || seed < 0 || seed > 2 ** 31 - 1) throw bad("INVALID_SEED", "シードが正しくありません")
  }
  let startImageUrl: string | null = null
  if (mode === "i2v") {
    if (typeof input.startImageUrl !== "string" || !isPublicHttpsUrl(input.startImageUrl)) {
      throw bad("INVALID_IMAGE", "画像（公開の https の URL）が必要です")
    }
    startImageUrl = input.startImageUrl
  }
  return { mode, quality, durationSec: durationSec as 5 | 10, width, height, prompt, negativePrompt, seed, startImageUrl }
}

export const toVideoTask = (row) => ({
  id: row.nanoid,
  nanoid: row.nanoid,
  mode: row.mode,
  quality: row.quality,
  durationSec: Number(row.duration_sec),
  width: Number(row.width),
  height: Number(row.height),
  prompt: row.prompt,
  status: row.status,
  progress: null,
  costCoins: Number(row.cost_coins),
  resultUrl: row.result_url ?? null,
  thumbUrl: row.thumb_url ?? null,
  error: row.error ?? null,
  createdAt: fromUtcText(row.created_at) ?? 0,
})

/** 画面用の設定。userId があれば本人の今日の本数と使える範囲も返す */
export const getVideoGenerationStatus = async (
  deps: { db; genlog; env; now: number },
  me?: { userId: string; planType?: string },
) => {
  const costs = Object.entries(VIDEO_COSTS).flatMap(([quality, bySec]) =>
    Object.entries(bySec).map(([sec, coins]) => ({ quality, durationSec: Number(sec), coins })),
  )
  const limits = Object.entries(VIDEO_PLAN_LIMITS).map(([plan, v]) => ({ plan, ...v }))
  const data: Record<string, unknown> = {
    enabled: videoGenerationEnabled(deps.env, me?.userId),
    limits,
    costs,
    maxPending: VIDEO_MAX_PENDING,
  }
  if (me) {
    const planType = await resolveCoinPlanType(deps.db, me.userId, me.planType ?? null, deps.now)
    const limit = VIDEO_PLAN_LIMITS[planType] ?? null
    const used = await countToday(deps.genlog, me.userId, deps.now)
    data.me = {
      planType,
      canUse: limit !== null,
      canUsePro: limit?.pro === true,
      perDay: limit?.perDay ?? 0,
      maxSec: limit?.maxSec ?? 0,
      usedToday: used,
    }
  }
  return data
}

/** 今日（JST）の本数。キャンセル・error は数えない（論理削除は数える） */
const countToday = async (genlog, userId: string, now: number) =>
  Number(
    (
      await genlog.queryOne(
        `SELECT COUNT(*) AS n FROM video_generation_tasks
          WHERE user_id = $1 AND created_at >= $2 AND status NOT IN ('error','canceled')`,
        [userId, toUtcText(jstDayStart(now))],
      )
    )?.n ?? 0,
  )

/** 先にコインを引いた依頼を返す（二重には返さない: coin_consumed を 1 → 0 にできた 1 回だけ） */
export const refundVideoGenerationTask = async (deps: { db; genlog; now: number }, nanoid: string, reason: string) => {
  const row = await deps.genlog.queryOne(
    `UPDATE video_generation_tasks SET coin_consumed = 0
      WHERE nanoid = $1 AND coin_consumed = 1 AND status IN ('error','canceled')
      RETURNING user_id, free_spent, premium_spent`,
    [nanoid],
  )
  if (!row) return false
  try {
    await refundCoins(deps.db, row.user_id, Number(row.free_spent ?? 0), Number(row.premium_spent ?? 0), deps.now, reason)
  } catch (e) {
    // 返せなかったので、次の機会にやり直せるよう印を戻す
    await deps.genlog.execute(`UPDATE video_generation_tasks SET coin_consumed = 1 WHERE nanoid = $1`, [nanoid])
    throw e
  }
  return true
}

const refundCoins = async (db, userId: string, free: number, premium: number, now: number, reason: string) => {
  if (premium > 0) {
    await grantCoins({ db, userId, freeCoins: 0, premiumCoins: premium, kind: "GRANT", reason: `動画生成の返却（${reason}）`, source: "video_generation_refund", now })
  }
  if (free > 0) {
    await grantCoins({
      db, userId, freeCoins: free, premiumCoins: 0, kind: "GRANT", reason: `動画生成の返却（${reason}）`, source: "video_generation_refund", now,
      expiresAt: now + 7 * 86400,
    })
  }
}

/** error になった依頼のコインを返す（一覧を取るたびに、この人の分だけ。最近 50 件の範囲） */
export const refundErroredVideoTasks = async (deps: { db; genlog; now: number }, userId: string) => {
  const rows = await deps.genlog.query(
    `SELECT nanoid FROM video_generation_tasks
      WHERE user_id = $1 AND status IN ('error','canceled') AND coin_consumed = 1
      ORDER BY id DESC LIMIT 50`,
    [userId],
  )
  for (const row of rows) await refundVideoGenerationTask(deps, row.nanoid, "生成に失敗")
}

/** cron 用: 全員の error / canceled でコインが戻っていない依頼を返す（status・id の索引の範囲で、新しい側から少しずつ） */
export const refundAllErroredVideoTasks = async (deps: { db; genlog; now: number }, limit = 50) => {
  const rows = await deps.genlog.query(
    `SELECT nanoid FROM video_generation_tasks
      WHERE status = 'error' AND coin_consumed = 1 AND id > (SELECT COALESCE(MAX(id), 0) FROM video_generation_tasks) - 5000
      ORDER BY id DESC LIMIT $1`,
    [limit],
  )
  let refunded = 0
  for (const row of rows) if (await refundVideoGenerationTask(deps, row.nanoid, "生成に失敗")) refunded++
  return refunded
}

export const createVideoGenerationTask = async (
  deps: { db; genlog; env; now: number },
  input: Record<string, unknown>,
) => {
  const { db, genlog, env, now } = deps
  const userId = typeof input.userId === "string" && input.userId !== "" ? input.userId : String(input.userId ?? "")
  if (!videoGenerationEnabled(env, userId)) throw new VideoGenerationError(403, "VIDEO_GENERATION_DISABLED", "動画生成はいま受け付けていません")
  if (!userId || userId === "undefined") throw bad("INVALID_USER", "userId が必要です")
  const fields = parseCreateInput(input)
  const planType = await resolveCoinPlanType(db, userId, input.planType ?? null, now)
  const limit = VIDEO_PLAN_LIMITS[planType]
  if (!limit) throw new VideoGenerationError(403, "VIDEO_PLAN_NOT_ALLOWED", "動画生成は有料プランの方だけ使えます")
  if (fields.quality === "pro" && !limit.pro) throw new VideoGenerationError(403, "VIDEO_PLAN_NOT_ALLOWED", "高画質はスタンダード以上のプランで使えます")
  if (fields.durationSec > limit.maxSec) throw new VideoGenerationError(403, "VIDEO_PLAN_NOT_ALLOWED", `${limit.maxSec} 秒までのプランです`)

  const dayStartText = toUtcText(jstDayStart(now))
  const used = await countToday(genlog, userId, now)
  if (used >= limit.perDay) throw new VideoGenerationError(429, "VIDEO_DAILY_LIMIT", `1 日 ${limit.perDay} 本までです。明日またお試しください`)
  const pending = Number(
    (await genlog.queryOne(`SELECT COUNT(*) AS n FROM video_generation_tasks WHERE user_id = $1 AND status IN ('wait','generating')`, [userId]))?.n ?? 0,
  )
  if (pending >= VIDEO_MAX_PENDING) throw new VideoGenerationError(429, "VIDEO_PENDING_LIMIT", `同時に ${VIDEO_MAX_PENDING} 本まで待てます。完了してからお試しください`)

  const cost = videoCost(fields.quality, fields.durationSec)
  const paid = await consumeCoins({ db, userId, amount: cost, reason: "動画生成", source: "video_generation" })
  if (!paid.ok) throw new VideoGenerationError(402, "VIDEO_COIN_SHORTAGE", `コインが足りません（${cost} コイン必要です）`)

  const nanoid = newVideoGenerationId()
  let inserted = []
  try {
    // 本数・保留の上限の確認と追加を 1 文で（同時に押されても超えないように）
    inserted = await genlog.query(
      `INSERT INTO video_generation_tasks(nanoid, user_id, mode, quality, duration_sec, width, height, prompt, negative_prompt, seed,
         start_image_url, status, cost_coins, coin_consumed, free_spent, premium_spent)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'wait', $12, 1, $13, $14
        WHERE (SELECT COUNT(*) FROM video_generation_tasks WHERE user_id = $2 AND created_at >= $15 AND status NOT IN ('error','canceled')) < $16
          AND (SELECT COUNT(*) FROM video_generation_tasks WHERE user_id = $2 AND status IN ('wait','generating')) < $17
       RETURNING nanoid`,
      [
        nanoid, userId, fields.mode, fields.quality, fields.durationSec, fields.width, fields.height, fields.prompt, fields.negativePrompt,
        fields.seed, fields.startImageUrl, cost, Number(paid.freeSpent ?? 0), Number(paid.premiumSpent ?? 0), dayStartText, limit.perDay, VIDEO_MAX_PENDING,
      ],
    )
  } catch (e) {
    await refundCoins(db, userId, Number(paid.freeSpent ?? 0), Number(paid.premiumSpent ?? 0), now, "受付に失敗")
    throw e
  }
  if (inserted.length === 0) {
    await refundCoins(db, userId, Number(paid.freeSpent ?? 0), Number(paid.premiumSpent ?? 0), now, "受付の上限")
    throw new VideoGenerationError(429, "VIDEO_DAILY_LIMIT", "受付が重なりました。少し待ってからもう一度お試しください")
  }
  return { nanoid, costCoins: cost, task: toVideoTask(await genlog.queryOne(`SELECT * FROM video_generation_tasks WHERE nanoid = $1`, [nanoid])) }
}

export const listVideoGenerationTasks = async (
  deps: { db; genlog; now: number },
  userId: string,
  opts: { limit?: number; beforeId?: number | null; offset?: number } = {},
) => {
  await refundErroredVideoTasks(deps, userId)
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 20), 1), 50)
  const offset = Math.max(Math.floor(opts.offset ?? 0), 0)
  const rows = await deps.genlog.query(
    `SELECT * FROM video_generation_tasks
      WHERE user_id = $1 AND is_deleted = 0 AND ($2 IS NULL OR id < $2)
      ORDER BY id DESC LIMIT $3 OFFSET $4`,
    [userId, opts.beforeId ?? null, limit, offset],
  )
  return rows.map(toVideoTask)
}

export const getVideoGenerationTask = async (deps: { genlog }, userId: string, nanoid: string) => {
  const row = await deps.genlog.queryOne(`SELECT * FROM video_generation_tasks WHERE nanoid = $1 AND user_id = $2 AND is_deleted = 0`, [nanoid, userId])
  return row ? toVideoTask(row) : null
}

/** wait のときだけ取り消せる（コインは返す） */
export const cancelVideoGenerationTask = async (deps: { db; genlog; now: number }, userId: string, nanoid: string) => {
  const row = await deps.genlog.queryOne(
    `UPDATE video_generation_tasks SET status = 'canceled', finished_at = $3
      WHERE nanoid = $1 AND user_id = $2 AND status = 'wait' RETURNING nanoid`,
    [nanoid, userId, toUtcText(deps.now)],
  )
  if (!row) throw new VideoGenerationError(409, "NOT_CANCELABLE", "生成が始まった（または終わった）依頼は取り消せません")
  await refundVideoGenerationTask(deps, nanoid, "取り消し")
  return getVideoGenerationTask(deps, userId, nanoid)
}

/** 論理削除（本数は戻らない。待ち・生成中は消せない） */
export const deleteVideoGenerationTask = async (deps: { genlog }, userId: string, nanoid: string) => {
  const row = await deps.genlog.queryOne(
    `UPDATE video_generation_tasks SET is_deleted = 1
      WHERE nanoid = $1 AND user_id = $2 AND status NOT IN ('wait','generating') RETURNING nanoid`,
    [nanoid, userId],
  )
  if (!row) throw new VideoGenerationError(409, "NOT_DELETABLE", "削除できない依頼です（待ち・生成中、または存在しません）")
  return true
}
