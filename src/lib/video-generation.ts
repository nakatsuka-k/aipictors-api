// @ts-nocheck -- 他の lib と同じく Db の戻り値は緩く扱う
// 動画生成（設定は video-generation-config.ts、外部 API とのやり取りは grok-video.ts、内容の確認は video-safety.ts）。
// 依頼は GENLOG の video_generation_tasks に engine = 'grok' で入り、grok-video.ts が外部 API に送る。
// （12/4 の一時期は engine = 'kreatorflow'。残っている依頼は kreatorflow-video.ts が最後まで片付ける）
// （以前の自前 GPU 版 engine = 'wan' は aipictors-cron の video-lane が作っていた。ワーカーの VIDEO_GENERATION_ENABLED は 0 のまま）
// 払いはプレミアムコインだけ（日次のフリーコインは使わない）。プランごとの毎月の無料枠（標準・5 秒）があれば先に使う。
// コイン（DB）と依頼（GENLOG）は別の D1。作成時に先にコインを引き、依頼が入らなければ返す。error / canceled の依頼は 1 回だけ返す。
import { consumeCoins, grantCoins } from "./coins"
import { resolveCoinPlanType } from "./daily-coins"
import { dispatchGrokVideos } from "./grok-video"
import { dispatchKreatorflowVideos } from "./kreatorflow-video"
import {
  VIDEO_BLOCK_STRIKES,
  VIDEO_COINS_PER_SEC,
  VIDEO_DURATIONS,
  VIDEO_ENGINE,
  VIDEO_FREE_SLOT,
  VIDEO_MAX_PENDING,
  VIDEO_MAX_PROMPT_LENGTH,
  VIDEO_MAX_SEC,
  VIDEO_PLAN_LIMITS,
  VIDEO_SIZES,
  aspectFromSize,
  isVideoAspect,
  isFreeSlotEligible,
  videoCost,
  videoGenerationEnabled,
} from "./video-generation-config"
import { findSexualPrompt, isAllowedImageHost, judgeVideoImage } from "./video-safety"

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
export const fromUtcText = (value: unknown) => {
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
  if (!VIDEO_DURATIONS.includes(durationSec as any)) throw bad("INVALID_DURATION", `長さは ${VIDEO_DURATIONS.join(" / ")} 秒です`)
  if (durationSec > VIDEO_MAX_SEC[quality]) throw bad("INVALID_DURATION", `高画質は ${VIDEO_MAX_SEC[quality]} 秒までです`)
  // 縦横は aspect（"16:9" など）か、古い画面の幅×高さから決める
  const aspect =
    isVideoAspect(input.aspect)
      ? input.aspect
      : Number(input.width) > 0 && Number(input.height) > 0
        ? aspectFromSize(Number(input.width), Number(input.height))
        : null
  if (!aspect) throw bad("INVALID_SIZE", "縦横を選んでください")
  const [width, height] = VIDEO_SIZES[quality][aspect]
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : ""
  const negativePrompt = typeof input.negativePrompt === "string" ? input.negativePrompt.trim() : ""
  if (prompt.length > VIDEO_MAX_PROMPT_LENGTH || negativePrompt.length > VIDEO_MAX_PROMPT_LENGTH) {
    throw bad("PROMPT_TOO_LONG", `プロンプトは ${VIDEO_MAX_PROMPT_LENGTH} 文字までです`)
  }
  if (mode === "t2v" && prompt.length === 0) throw bad("PROMPT_REQUIRED", "プロンプトを入力してください")
  if (findSexualPrompt(prompt)) throw bad("PROMPT_NOT_ALLOWED", "動画生成は全年齢向けの内容だけ作れます。プロンプトを見直してください")
  let seed: number | null = null
  if (input.seed !== undefined && input.seed !== null) {
    seed = Number(input.seed)
    if (!Number.isInteger(seed) || seed < 0 || seed > 2 ** 31 - 1) throw bad("INVALID_SEED", "シードが正しくありません")
  }
  let startImageUrl: string | null = null
  if (mode === "i2v") {
    if (typeof input.startImageUrl !== "string" || !isPublicHttpsUrl(input.startImageUrl) || !isAllowedImageHost(input.startImageUrl)) {
      throw bad("INVALID_IMAGE", "画像（Aipictors に置いた画像）が必要です")
    }
    startImageUrl = input.startImageUrl
  }
  return { mode, quality, durationSec, aspect, width, height, prompt, negativePrompt, seed, startImageUrl }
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
  isFree: Number(row.free_slot ?? 0) === 1,
  aspect: row.aspect ?? aspectFromSize(Number(row.width), Number(row.height)),
  resultUrl: row.result_url ?? null,
  thumbUrl: row.thumb_url ?? null,
  /** 画像から作ったときの元画像（本人の履歴で、同じ画像からもう一度作るのに使う） */
  startImageUrl: row.start_image_url ?? null,
  error: row.error ?? null,
  createdAt: fromUtcText(row.created_at) ?? 0,
})

/** 画面用の設定。userId があれば本人の今日の本数・今月の無料枠・使える範囲も返す */
export const getVideoGenerationStatus = async (
  deps: { db; genlog; env; now: number },
  me?: { userId: string; planType?: string },
) => {
  const costs = Object.entries(VIDEO_COINS_PER_SEC).flatMap(([quality, perSec]) =>
    VIDEO_DURATIONS.filter((sec) => sec <= VIDEO_MAX_SEC[quality]).map((sec) => ({ quality, durationSec: sec, coins: perSec * sec })),
  )
  const limits = Object.entries(VIDEO_PLAN_LIMITS).map(([plan, v]) => ({ plan, perDay: v.perDay, freePerMonth: v.freePerMonth, pro: true, maxSec: VIDEO_MAX_SEC.normal }))
  const data: Record<string, unknown> = {
    enabled: videoGenerationEnabled(deps.env, me?.userId),
    limits,
    costs,
    maxPending: VIDEO_MAX_PENDING,
    durations: [...VIDEO_DURATIONS],
    maxSecPro: VIDEO_MAX_SEC.pro,
    freeSlot: { quality: VIDEO_FREE_SLOT.quality, maxSec: VIDEO_FREE_SLOT.maxSec },
    premiumOnly: true,
    queueLength: await countQueue(deps.genlog),
  }
  if (me) {
    const planType = await resolveCoinPlanType(deps.db, me.userId, me.planType ?? null, deps.now)
    const limit = VIDEO_PLAN_LIMITS[planType] ?? VIDEO_PLAN_LIMITS.FREE
    const [used, freeUsed, suspendedUntil] = await Promise.all([
      countToday(deps.genlog, me.userId, deps.now),
      countFreeThisMonth(deps.genlog, me.userId, deps.now),
      suspendedUntilFor(deps.genlog, me.userId, deps.now),
    ])
    data.me = {
      planType,
      canUse: suspendedUntil === null,
      canUsePro: suspendedUntil === null,
      perDay: limit.perDay,
      maxSec: VIDEO_MAX_SEC.normal,
      usedToday: used,
      freePerMonth: limit.freePerMonth,
      freeUsedThisMonth: freeUsed,
      freeLeftThisMonth: Math.max(0, limit.freePerMonth - freeUsed),
      suspendedUntil,
    }
  }
  return data
}

/** JST の今月 1 日 0 時（UNIX 秒） */
export const jstMonthStart = (now: number) => {
  const d = new Date((now + JST) * 1000)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000 - JST
}

/** 待っている本数（画面の「順番待ち」） */
const countQueue = async (genlog) =>
  Number((await genlog.queryOne(`SELECT COUNT(*) AS n FROM video_generation_tasks WHERE status = 'wait' AND engine IN ('grok','kreatorflow')`))?.n ?? 0)

/** 今月（JST）に無料枠で作った本数。失敗・取り消しは数えない */
const countFreeThisMonth = async (genlog, userId: string, now: number) =>
  Number(
    (
      await genlog.queryOne(
        `SELECT COUNT(*) AS n FROM video_generation_tasks
          WHERE user_id = $1 AND created_at >= $2 AND free_slot = 1 AND status NOT IN ('error','canceled')`,
        [userId, toUtcText(jstMonthStart(now))],
      )
    )?.n ?? 0,
  )

/** 外部 API の審査で続けて断られた人は、最後に断られてから一定期間作れない */
const suspendedUntilFor = async (genlog, userId: string, now: number) => {
  const { count, windowDays, suspendDays } = VIDEO_BLOCK_STRIKES
  const rows = await genlog.query(
    `SELECT created_at FROM video_generation_strikes WHERE user_id = $1 AND created_at >= $2 ORDER BY created_at DESC LIMIT $3`,
    [userId, toUtcText(now - (windowDays + suspendDays) * 86400), count],
  )
  if (rows.length < count) return null
  const newest = fromUtcText(rows[0].created_at) ?? 0
  const oldest = fromUtcText(rows[rows.length - 1].created_at) ?? 0
  if (newest - oldest > windowDays * 86400) return null
  const until = newest + suspendDays * 86400
  return until > now ? until : null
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
  deps: { db; genlog; env; now: number; waitUntil?: (p: Promise<unknown>) => void },
  input: Record<string, unknown>,
) => {
  const { db, genlog, env, now } = deps
  const userId = typeof input.userId === "string" && input.userId !== "" ? input.userId : String(input.userId ?? "")
  if (!videoGenerationEnabled(env, userId)) throw new VideoGenerationError(403, "VIDEO_GENERATION_DISABLED", "動画生成はいま受け付けていません")
  if (!userId || userId === "undefined") throw bad("INVALID_USER", "userId が必要です")
  const fields = parseCreateInput(input)
  const planType = await resolveCoinPlanType(db, userId, input.planType ?? null, now)
  const limit = VIDEO_PLAN_LIMITS[planType] ?? VIDEO_PLAN_LIMITS.FREE
  const suspendedUntil = await suspendedUntilFor(genlog, userId, now)
  if (suspendedUntil !== null) {
    throw new VideoGenerationError(403, "VIDEO_SUSPENDED", "内容の審査で続けて止められたため、しばらく動画生成を使えません")
  }

  const dayStartText = toUtcText(jstDayStart(now))
  const used = await countToday(genlog, userId, now)
  if (used >= limit.perDay) throw new VideoGenerationError(429, "VIDEO_DAILY_LIMIT", `1 日 ${limit.perDay} 本までです。明日またお試しください`)
  const pending = Number(
    (await genlog.queryOne(`SELECT COUNT(*) AS n FROM video_generation_tasks WHERE user_id = $1 AND status IN ('wait','generating')`, [userId]))?.n ?? 0,
  )
  if (pending >= VIDEO_MAX_PENDING) throw new VideoGenerationError(429, "VIDEO_PENDING_LIMIT", `同時に ${VIDEO_MAX_PENDING} 本まで待てます。完了してからお試しください`)

  // 無料枠（今月、標準・5 秒）が残っていれば先に使う。使わない指定（useFreeSlot: false）なら使わない
  const monthStartText = toUtcText(jstMonthStart(now))
  const wantsFree = input.useFreeSlot !== false && isFreeSlotEligible(fields.quality, fields.durationSec)
  const useFree = wantsFree && limit.freePerMonth > 0 && (await countFreeThisMonth(genlog, userId, now)) < limit.freePerMonth

  const cost = useFree ? 0 : videoCost(fields.quality, fields.durationSec)
  let paid = { ok: true, freeSpent: 0, premiumSpent: 0 }
  if (cost > 0) {
    paid = await consumeCoins({ db, userId, amount: cost, reason: "動画生成", source: "video_generation", premiumOnly: true })
    if (!paid.ok) throw new VideoGenerationError(402, "VIDEO_COIN_SHORTAGE", `プレミアムコインが足りません（${cost} コイン必要です）`)
  }

  const nanoid = newVideoGenerationId()
  // 文章からはこの時点で確認済み。画像からは裏で画像を確かめてから送る（moderation が 'ok' になるまで送らない）
  const moderation = fields.mode === "t2v" ? "ok" : null
  let inserted = []
  try {
    // 本数・保留・無料枠の上限の確認と追加を 1 文で（同時に押されても超えないように）
    inserted = await genlog.query(
      `INSERT INTO video_generation_tasks(nanoid, user_id, mode, quality, duration_sec, width, height, prompt, negative_prompt, seed,
         start_image_url, status, cost_coins, coin_consumed, free_spent, premium_spent, engine, aspect, free_slot, moderation)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'wait', $12, $13, $14, $15, $24, $18, $19, $20
        WHERE (SELECT COUNT(*) FROM video_generation_tasks WHERE user_id = $2 AND created_at >= $16 AND status NOT IN ('error','canceled')) < $17
          AND (SELECT COUNT(*) FROM video_generation_tasks WHERE user_id = $2 AND status IN ('wait','generating')) < $21
          AND ($19 = 0 OR (SELECT COUNT(*) FROM video_generation_tasks WHERE user_id = $2 AND created_at >= $22 AND free_slot = 1 AND status NOT IN ('error','canceled')) < $23)
       RETURNING nanoid`,
      [
        nanoid, userId, fields.mode, fields.quality, fields.durationSec, fields.width, fields.height, fields.prompt, fields.negativePrompt,
        fields.seed, fields.startImageUrl, cost, cost > 0 ? 1 : 0, Number(paid.freeSpent ?? 0), Number(paid.premiumSpent ?? 0), dayStartText, limit.perDay,
        fields.aspect, useFree ? 1 : 0, moderation, VIDEO_MAX_PENDING, monthStartText, limit.freePerMonth, VIDEO_ENGINE,
      ],
    )
  } catch (e) {
    if (cost > 0) await refundCoins(db, userId, Number(paid.freeSpent ?? 0), Number(paid.premiumSpent ?? 0), now, "受付に失敗")
    throw e
  }
  if (inserted.length === 0) {
    if (cost > 0) await refundCoins(db, userId, Number(paid.freeSpent ?? 0), Number(paid.premiumSpent ?? 0), now, "受付の上限")
    throw new VideoGenerationError(429, "VIDEO_DAILY_LIMIT", "受付が重なりました。少し待ってからもう一度お試しください")
  }
  // すぐ送る（画像の確認・空き枠があれば）。失敗しても 1 分ごとの cron が拾う
  if (deps.waitUntil && env.VIDEO_KICK_ON_CREATE !== "0") {
    deps.waitUntil(
      processVideoQueue({ ...deps, classify: deps.classify ?? null }).catch((e) =>
        console.error(JSON.stringify({ event: "video_generation.kick_failed", error: String(e?.stack ?? e) })),
      ),
    )
  }
  return { nanoid, costCoins: cost, task: toVideoTask(await genlog.queryOne(`SELECT * FROM video_generation_tasks WHERE nanoid = $1`, [nanoid])) }
}

/** 画像から作る依頼の画像を確かめる（image-tagger）。通らなければ error にしてコインを返す */
export const checkPendingVideoImages = async (deps: { db; genlog; now: number; classify? }) => {
  const rows = await deps.genlog.query(
    `SELECT id, nanoid, start_image_url FROM video_generation_tasks
      WHERE status = 'wait' AND engine IN ('grok','kreatorflow') AND moderation IS NULL AND is_deleted = 0 ORDER BY id LIMIT 10`,
  )
  if (rows.length === 0) return { checked: 0 }
  if (!deps.classify) return { checked: 0, reason: "no_classifier" }
  let result
  try {
    result = await deps.classify(rows.map((r) => r.start_image_url))
  } catch (e) {
    console.error(JSON.stringify({ event: "video_generation.image_check_failed", error: String(e).slice(0, 300) }))
    return { checked: 0, reason: "classifier_error" }
  }
  const images = result?.images ?? []
  let rejected = 0
  for (const [i, row] of rows.entries()) {
    const verdict = judgeVideoImage(images[i])
    if (verdict.ok) {
      await deps.genlog.execute(`UPDATE video_generation_tasks SET moderation = 'ok' WHERE id = $1 AND moderation IS NULL`, [row.id])
      continue
    }
    if (verdict.reason === "IMAGE_CHECK_FAILED") {
      // 画像が読めなかった（消えた・形式違い）: error にして返す
      await deps.genlog.execute(
        `UPDATE video_generation_tasks SET moderation = 'unreadable', status = 'error', error = $2, finished_at = $3 WHERE id = $1 AND status = 'wait'`,
        [row.id, "画像を読み込めませんでした（コインは返却しました）", toUtcText(deps.now)],
      )
    } else {
      rejected++
      await deps.genlog.execute(
        `UPDATE video_generation_tasks SET moderation = $2, status = 'error', error = $3, finished_at = $4 WHERE id = $1 AND status = 'wait'`,
        [row.id, `rejected:${verdict.reason}`, "動画にできるのは全年齢向けの画像だけです（コインは返却しました）", toUtcText(deps.now)],
      )
      console.log(JSON.stringify({ event: "video_generation.image_rejected", nanoid: row.nanoid, reason: verdict.reason }))
    }
    await refundVideoGenerationTask(deps, row.nanoid, "画像の確認")
  }
  return { checked: rows.length, rejected }
}

/** 画像の確認 → 外部 API への送信（作成の直後と 1 分ごとの cron） */
export const processVideoQueue = async (deps: { db; genlog; env; now: number; classify? }) => {
  const check = await checkPendingVideoImages(deps)
  const dispatch = await dispatchGrokVideos(deps)
  const legacy = await dispatchKreatorflowVideos(deps)
  return { check, dispatch, legacy }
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
