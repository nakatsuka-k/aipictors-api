// @ts-nocheck -- 他の lib と同じく Db の戻り値は緩く扱う
// 動画生成の実体: xAI の動画 API（https://docs.grok.com/developers/model-capabilities/video/generation）に送り、
// できた mp4 を R2 に置く。依頼は GENLOG の video_generation_tasks（engine = 'grok'）。
// - 標準は grok-imagine-video-1.5-lite の 720p、高画質は grok-imagine-video-1.5 の 1080p（ネイティブ）。どちらも音つき（日本語のセリフも自然）。
// - 送る: 作成の直後と cron（1 分ごと。1 回の cron の中で 15 秒おきに数回回す）。xAI に Webhook は無いので GET /v1/videos/:id で確かめる。
// - 失敗（failed / expired）は error にしてコインを返す。内容の審査で断られた（respect_moderation=false、作成時の 403）は
//   video_generation_strikes に記録し、続く人は一定期間作れなくする（video-generation.ts）。違反は xAI 側で 1 回 $0.05 かかる。
// - 鍵は動画専用（secret XAI_VIDEO_API_KEY）。ほかの機能の鍵と分けて、止められても巻き込まないようにしている。値はログに出さない。
import { fromUtcText, refundVideoGenerationTask, toUtcText } from "./video-generation"

const XAI_BASE = "https://api.x.ai"
export const GROK_VIDEO_MODEL = { normal: "grok-imagine-video-1.5-lite", pro: "grok-imagine-video-1.5" }
export const GROK_VIDEO_RESOLUTION = { normal: "720p", pro: "1080p" }
/** 同時に生成中にしておく本数の上限（xAI は 1 秒 10 件まで受ける。費用の暴走を防ぐための上限） */
const MAX_IN_FLIGHT = 8
/** 送る試行の上限（超えたら失敗にして返す） */
const MAX_DISPATCH_ATTEMPTS = 3
/** 生成中のまま、これを過ぎたら打ち切って返す（ふつう 30〜60 秒） */
const STALE_GENERATING_SEC = 15 * 60
const PUBLIC_FILES_BASE = "https://generative-files.aipictors.com"
const DEFAULT_I2V_PROMPT = "この絵の絵柄・色・キャラクターデザインをそのまま保って、自然に生き生きと動かす。"

const log = (event: string, data: Record<string, unknown>) => console.log(JSON.stringify({ event: `video_grok.${event}`, ...data }))

const xaiFetch = async (env, path: string, init: RequestInit = {}, fetchImpl = fetch) => {
  const res = await fetchImpl(`${XAI_BASE}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${env.XAI_VIDEO_API_KEY}`, "content-type": "application/json", "user-agent": "aipictors-api/1", ...(init.headers ?? {}) },
    signal: init.signal ?? AbortSignal.timeout(60_000),
  })
  const text = await res.text()
  let body = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = { raw: text.slice(0, 300) }
  }
  return { status: res.status, ok: res.ok, body }
}

const safetyUser = async (userId: string) => {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`aipictors-video:${userId}`))
  return "u_" + [...new Uint8Array(d)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("")
}

export const grokFriendlyError = (kind: "blocked" | "timeout" | "failed") =>
  kind === "blocked"
    ? "内容の審査で生成できませんでした。全年齢向けの画像と内容でお試しください（コインは返却しました）"
    : kind === "timeout"
      ? "時間内に生成できませんでした（コインは返却しました）"
      : "生成に失敗しました（コインは返却しました）"

const errorText = (body) => String(body?.error?.message ?? body?.error ?? body?.message ?? body?.code ?? body?.raw ?? "").slice(0, 200)

const buildRequest = async (task) => {
  const quality = task.quality === "pro" ? "pro" : "normal"
  const body: Record<string, unknown> = {
    model: GROK_VIDEO_MODEL[quality],
    prompt: task.prompt || DEFAULT_I2V_PROMPT,
    duration: Number(task.duration_sec),
    resolution: GROK_VIDEO_RESOLUTION[quality],
    // 画像からのときは画像の縦横になる（aspect_ratio は無視される）
    aspect_ratio: task.aspect || "16:9",
    user: await safetyUser(String(task.user_id)),
  }
  if (task.mode === "i2v" && task.start_image_url) body.image = { url: task.start_image_url }
  return body
}

const recordStrike = async (genlog, task, reason: string, now: number) => {
  await genlog.execute(`INSERT INTO video_generation_strikes(user_id, task_nanoid, reason, created_at) VALUES ($1, $2, $3, $4)`, [
    String(task.user_id), task.nanoid, reason, toUtcText(now),
  ])
  log("blocked", { nanoid: task.nanoid, user: String(task.user_id), reason })
}

const finishError = async (deps, task, message: string, code: string | null) => {
  await deps.genlog.execute(
    `UPDATE video_generation_tasks SET status = 'error', error = $2, provider_error = $3, finished_at = $4 WHERE id = $1 AND status IN ('wait','generating')`,
    [task.id, message, code, toUtcText(deps.now)],
  )
  await refundVideoGenerationTask(deps, task.nanoid, "生成に失敗").catch((e) => log("refund_failed", { nanoid: task.nanoid, error: String(e) }))
}

/** wait の依頼（内容の確認が済んだもの）を、上限まで送る */
export const dispatchGrokVideos = async (deps: { db; genlog; env; now: number; fetchImpl? }) => {
  const { genlog, env, now } = deps
  if (!env.XAI_VIDEO_API_KEY) return { dispatched: 0, reason: "no_key" }
  const running = Number((await genlog.queryOne(`SELECT COUNT(*) AS n FROM video_generation_tasks WHERE status = 'generating' AND engine = 'grok'`))?.n ?? 0)
  let free = MAX_IN_FLIGHT - running
  let dispatched = 0
  while (free > 0) {
    const task = await genlog.queryOne(
      `UPDATE video_generation_tasks SET status = 'generating', started_at = $1, attempts = attempts + 1
        WHERE id = (SELECT id FROM video_generation_tasks WHERE status = 'wait' AND engine = 'grok' AND moderation = 'ok' AND is_deleted = 0 ORDER BY id LIMIT 1)
          AND status = 'wait'
        RETURNING *`,
      [toUtcText(now)],
    )
    if (!task) break
    // 送れないままやり直しが続く依頼は 3 回で失敗にしてコインを返す（kreatorflow-video.ts と同じ）。1 回ごとに attempts が増える
    if (Number(task.attempts) > MAX_DISPATCH_ATTEMPTS) {
      log("attempts_exceeded", { nanoid: task.nanoid, attempts: Number(task.attempts) })
      await finishError(deps, task, grokFriendlyError("failed"), "dispatch_attempts_exceeded")
      continue
    }
    let res
    try {
      res = await xaiFetch(env, "/v1/videos/generations", { method: "POST", body: JSON.stringify(await buildRequest(task)) }, deps.fetchImpl)
    } catch (e) {
      // タイムアウト・通信の失敗: wait に戻して次の機会に（xAI 側に届いていた場合に備え、3 回までで止める）
      log("dispatch_error", { nanoid: task.nanoid, attempts: Number(task.attempts), error: String(e).slice(0, 200) })
      await genlog.execute(`UPDATE video_generation_tasks SET status = 'wait', started_at = NULL WHERE id = $1 AND status = 'generating'`, [task.id])
      break
    }
    const requestId = res.body?.request_id
    if (res.ok && requestId) {
      await genlog.execute(`UPDATE video_generation_tasks SET provider_job_id = $2 WHERE id = $1`, [task.id, requestId])
      log("dispatched", { nanoid: task.nanoid, request: requestId, model: GROK_VIDEO_MODEL[task.quality === "pro" ? "pro" : "normal"] })
      dispatched++
      free--
      continue
    }
    log("dispatch_failed", { nanoid: task.nanoid, status: res.status, error: errorText(res.body) })
    // 429・5xx・鍵の問題（401）・残高（402）は一時的: wait に戻して次の機会に
    if (res.status === 429 || res.status >= 500 || res.status === 401 || res.status === 402) {
      // 鍵・残高・混雑（401/402/429）は送れていないので試行に数えない（長く続いても失敗にしない）。5xx は届いたかもしれないので数える
      const notSent = res.status === 401 || res.status === 402 || res.status === 429
      await genlog.execute(
        `UPDATE video_generation_tasks SET status = 'wait', started_at = NULL, attempts = CASE WHEN $2 = 1 AND attempts > 0 THEN attempts - 1 ELSE attempts END WHERE id = $1 AND status = 'generating'`,
        [task.id, notSent ? 1 : 0],
      )
      if (res.status === 401 || res.status === 402) log("needs_attention", { status: res.status })
      break
    }
    // 403 は内容の審査（違反）として扱う
    if (res.status === 403) {
      await recordStrike(genlog, task, "create_403", now)
      await finishError(deps, task, grokFriendlyError("blocked"), `blocked:${errorText(res.body).slice(0, 80)}`)
    } else {
      await finishError(deps, task, grokFriendlyError("failed"), `create_${res.status}:${errorText(res.body).slice(0, 80)}`)
    }
  }
  return { dispatched }
}

/** mp4 を R2 に置いて公開 URL を返す */
const storeVideo = async (env, url: string, task, now: number, fetchImpl = fetch) => {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(120_000) })
  if (!res.ok) throw new Error(`video ${res.status}`)
  const ym = new Date(now * 1000).toISOString().slice(0, 7).replace("-", "/")
  const objectKey = `videos/${ym}/${task.nanoid}.mp4`
  const bytes = await res.arrayBuffer()
  await env.GENERATIVE_FILES.put(objectKey, bytes, { httpMetadata: { contentType: "video/mp4", cacheControl: "public, max-age=31536000, immutable" } })
  return { url: `${PUBLIC_FILES_BASE}/${objectKey}`, bytes: bytes.byteLength }
}

/** 1 本の生成中の依頼を xAI に確かめ、終わっていれば片付ける */
export const syncGrokTask = async (deps: { db; genlog; env; now: number; fetchImpl? }, task) => {
  if (!task?.provider_job_id || !deps.env.XAI_VIDEO_API_KEY) return "skip"
  const res = await xaiFetch(deps.env, `/v1/videos/${encodeURIComponent(task.provider_job_id)}`, {}, deps.fetchImpl)
  const d = res.body
  if (!res.ok || !d) {
    log("poll_failed", { nanoid: task.nanoid, status: res.status })
    return "poll_failed"
  }
  if (d.status === "done") {
    const usd = Number(d.usage?.cost_in_usd_ticks ?? 0) / 1e10
    if (d.video?.respect_moderation === false || !d.video?.url) {
      await recordStrike(deps.genlog, task, "moderation", deps.now)
      await deps.genlog.execute(`UPDATE video_generation_tasks SET provider_cost = $2 WHERE id = $1`, [task.id, usd])
      await finishError(deps, task, grokFriendlyError("blocked"), "moderation")
      return "blocked"
    }
    try {
      const stored = await storeVideo(deps.env, d.video.url, task, deps.now, deps.fetchImpl)
      await deps.genlog.execute(
        `UPDATE video_generation_tasks
            SET status = 'done', result_url = $2, thumb_url = COALESCE(thumb_url, start_image_url), provider_cost = $3, finished_at = $4
          WHERE id = $1 AND status = 'generating'`,
        [task.id, stored.url, usd, toUtcText(deps.now)],
      )
      log("done", { nanoid: task.nanoid, bytes: stored.bytes, usd })
      return "done"
    } catch (e) {
      log("store_failed", { nanoid: task.nanoid, error: String(e) })
      return "store_failed"
    }
  }
  if (d.status === "failed" || d.status === "expired") {
    const code = d.error?.code ?? d.status
    log("failed", { nanoid: task.nanoid, status: d.status, code, message: String(d.error?.message ?? "").slice(0, 200) })
    if (code === "permission_denied") {
      await recordStrike(deps.genlog, task, "permission_denied", deps.now)
      await finishError(deps, task, grokFriendlyError("blocked"), "permission_denied")
    } else {
      await finishError(deps, task, grokFriendlyError(d.status === "expired" ? "timeout" : "failed"), String(code))
    }
    return d.status
  }
  const started = fromUtcText(task.started_at ?? task.created_at)
  if (started !== null && deps.now - started > STALE_GENERATING_SEC) {
    log("stale", { nanoid: task.nanoid })
    await finishError(deps, task, grokFriendlyError("timeout"), "stale")
    return "stale"
  }
  return "running"
}

/** 生成中を確かめてから、空いた枠に wait を送る */
export const runGrokVideoJobs = async (deps: { db; genlog; env; now: number; fetchImpl? }) => {
  const generating = await deps.genlog.query(
    `SELECT * FROM video_generation_tasks WHERE status = 'generating' AND engine = 'grok' ORDER BY id LIMIT 20`,
  )
  const synced = {}
  for (const task of generating) {
    if (!task.provider_job_id) {
      // 送る途中で落ちた: 3 分たっていれば wait に戻す
      const started = fromUtcText(task.started_at ?? task.created_at)
      if (started !== null && deps.now - started > 180) {
        await deps.genlog.execute(`UPDATE video_generation_tasks SET status = 'wait', started_at = NULL WHERE id = $1 AND status = 'generating' AND provider_job_id IS NULL`, [task.id])
      }
      continue
    }
    const r = await syncGrokTask(deps, task)
    synced[r] = (synced[r] ?? 0) + 1
  }
  const dispatch = await dispatchGrokVideos(deps)
  return { synced, ...dispatch }
}
