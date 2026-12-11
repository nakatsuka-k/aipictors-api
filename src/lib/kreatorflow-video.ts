// @ts-nocheck -- 他の lib と同じく Db の戻り値は緩く扱う
// 動画生成の実体: 外部の動画 API（KreatorFlow、https://kreatorflow.ai/openapi.json）に送り、できた mp4 を R2 に置く。
// - 依頼（GENLOG の video_generation_tasks、engine = 'kreatorflow'）は作成時に wait で入る。
// - 送る: 作成の直後・Webhook を受けたとき・1 分ごとの cron で dispatchKreatorflowVideos を呼ぶ。
//   KreatorFlow は API キー 1 本につき同時 2 本まで（429 concurrency_limit）。規約で「キーを増やして上限を回避しない」とあるので
//   キーは 1 本で使う（枠を増やすときは KreatorFlow に書面で頼み、別のキーを許可されたらカンマ区切りで足す）。
// - 受け取る: Webhook（/webhooks/kreatorflow/:nanoid）か cron で GET /v1/jobs/:id を見て、completed なら mp4 を
//   R2（GENERATIVE_FILES の videos/ 以下、https://generative-files.aipictors.com）に置いて done にする。
//   failed / canceled / blocked は error にしてコインを返す（KreatorFlow 側も失敗分は請求しない）。blocked（内容の審査で拒否）は
//   video_generation_strikes に記録し、続く人は一定期間作れなくする（video-generation.ts）。
// キーの値はログに出さない。
import { tokensEqual } from "./auth"
import { fromUtcText, refundVideoGenerationTask, toUtcText } from "./video-generation"
import { VIDEO_RESOLUTION } from "./video-generation-config"

export const KREATORFLOW_BASE = "https://kreatorflow.ai"
export const KREATORFLOW_MODEL = "kreator-video-minimax-h3"
const PER_KEY_CONCURRENCY = 2
/** 生成中のまま、これを過ぎたら KreatorFlow に確かめて終わらせる（ふつう 3〜5 分） */
const STALE_GENERATING_SEC = 30 * 60
const PUBLIC_FILES_BASE = "https://generative-files.aipictors.com"

export const kreatorflowKeys = (env) =>
  String(env.KREATORFLOW_API_KEYS ?? env.KREATORFLOW_API_KEY ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean)

const keyIndexFor = (keys: string[], index: number | null | undefined) =>
  Number.isInteger(index) && index >= 0 && index < keys.length ? index : 0

const kfFetch = async (key: string, path: string, init: RequestInit = {}, fetchImpl = fetch) => {
  const res = await fetchImpl(`${KREATORFLOW_BASE}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "user-agent": "aipictors-api/1", ...(init.headers ?? {}) },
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

/** Webhook の URL に付ける署名（nanoid ごと。秘密は KREATORFLOW_WEBHOOK_SECRET） */
export const webhookToken = async (env, nanoid: string) => {
  const secret = String(env.KREATORFLOW_WEBHOOK_SECRET ?? "")
  if (!secret) return ""
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`kf:${nanoid}`))
  return [...new Uint8Array(sig)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("")
}

const safetyIdentifier = async (userId: string) => {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`aipictors-video:${userId}`))
  return "u_" + [...new Uint8Array(d)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("")
}

/** 画面に出す失敗の文（KreatorFlow の errorCode から） */
export const friendlyError = (code: string | null | undefined, status: string | null | undefined) => {
  if (status === "blocked" || code === "generation_rejected" || code === "image_rejected" || code === "reference_rejected") {
    return "内容の審査で生成できませんでした。全年齢向けの画像と内容でお試しください（コインは返却しました）"
  }
  if (code === "generation_timeout") return "時間内に生成できませんでした（コインは返却しました）"
  if (code === "prompt_too_long") return "プロンプトが長すぎます（コインは返却しました）"
  return "生成に失敗しました（コインは返却しました）"
}

const isBlocked = (job) =>
  job?.status === "blocked" || ["generation_rejected", "image_rejected", "reference_rejected"].includes(job?.errorCode)

/** 画像を KreatorFlow に上げて upload_id を返す（MiniMax H3 は first_frame_url を受けず、upload_id だけ受ける） */
const uploadFirstFrame = async (key: string, imageUrl: string, fetchImpl = fetch) => {
  const img = await fetchImpl(imageUrl, { signal: AbortSignal.timeout(30_000) })
  if (!img.ok) throw new Error(`image ${img.status}`)
  const bytes = await img.arrayBuffer()
  const mime = (img.headers.get("content-type") ?? "image/png").split(";")[0].trim() || "image/png"
  const ext = mime.includes("jpeg") ? "jpg" : mime.includes("webp") ? "webp" : "png"
  const created = await kfFetch(key, "/v1/uploads", {
    method: "POST",
    body: JSON.stringify({ file_name: `first-frame.${ext}`, mime_type: mime, file_size: bytes.byteLength, upload_type: "IMAGE" }),
  }, fetchImpl)
  const up = created.body?.data ?? created.body
  if (!created.ok || !up?.upload_id || !up?.direct_upload_url) throw new Error(`upload ${created.status} ${created.body?.code ?? ""}`)
  const put = await fetchImpl(up.direct_upload_url, { method: "PUT", headers: up.direct_upload_headers ?? { "content-type": mime }, body: bytes, signal: AbortSignal.timeout(60_000) })
  if (!put.ok) throw new Error(`upload put ${put.status}`)
  const done = await kfFetch(key, "/v1/uploads/complete", { method: "POST", body: JSON.stringify({ upload_id: up.upload_id }) }, fetchImpl)
  const ready = done.body?.data ?? done.body
  if (!done.ok || ready?.status !== "ready") throw new Error(`upload complete ${done.status} ${done.body?.code ?? ""}`)
  return ready.upload_id ?? up.upload_id
}

const buildRequest = async (env, task, nanoid: string, key: string, fetchImpl = fetch) => {
  const body: Record<string, unknown> = {
    model: KREATORFLOW_MODEL,
    prompt: task.prompt || "Animate this illustration with natural, lively motion. Keep the original 2D illustration style, colors and character design.",
    duration: Number(task.duration_sec),
    resolution: VIDEO_RESOLUTION[task.quality] ?? "720p",
    aspect_ratio: task.aspect || "16:9",
    // 音はつけない: このモデルの音は日本語の指示文をそのまま読み上げたり、意味のない日本語を喋ったりして不自然だった（2026-12-04 実測。
    // 「声を入れない」と指示しても喋る）。音をオフにしても料金は同じ
    generate_audio: false,
    watermark: false,
    safety_identifier: await safetyIdentifier(String(task.user_id)),
    idempotency_key: `aipictors-video-${nanoid}`,
  }
  if (task.mode === "i2v" && task.start_image_url) body.first_frame_upload_id = await uploadFirstFrame(key, task.start_image_url, fetchImpl)
  if (task.seed !== null && task.seed !== undefined) body.seed = Number(task.seed)
  const token = await webhookToken(env, nanoid)
  if (token) body.webhook_url = `${env.PUBLIC_API_BASE_URL ?? "https://backend.aipictors.com"}/webhooks/kreatorflow/${nanoid}?t=${token}`
  return body
}

const log = (event: string, data: Record<string, unknown>) => console.log(JSON.stringify({ event: `video_kf.${event}`, ...data }))

/** wait の依頼を空いている枠の数だけ送る */
export const dispatchKreatorflowVideos = async (deps: { db; genlog; env; now: number; fetchImpl? }) => {
  const { genlog, env, now } = deps
  const keys = kreatorflowKeys(env)
  if (keys.length === 0) return { dispatched: 0, reason: "no_key" }
  const running = await genlog.query(
    `SELECT provider_key_index AS k, COUNT(*) AS n FROM video_generation_tasks
      WHERE status = 'generating' AND engine = 'kreatorflow' GROUP BY provider_key_index`,
  )
  const used = new Map(running.map((r) => [Number(r.k ?? 0), Number(r.n)]))
  let dispatched = 0
  for (let k = 0; k < keys.length; k++) {
    let free = PER_KEY_CONCURRENCY - (used.get(k) ?? 0)
    while (free > 0) {
      // 一番古い wait を取る（同時に呼ばれても 1 本は 1 回だけ取れる）
      const task = await genlog.queryOne(
        `UPDATE video_generation_tasks SET status = 'generating', started_at = $1, provider_key_index = $2, attempts = attempts + 1
          WHERE id = (SELECT id FROM video_generation_tasks WHERE status = 'wait' AND engine = 'kreatorflow' AND moderation = 'ok' AND is_deleted = 0 ORDER BY id LIMIT 1)
            AND status = 'wait'
          RETURNING *`,
        [toUtcText(now), k],
      )
      if (!task) return { dispatched }
      let request
      try {
        request = await buildRequest(env, task, task.nanoid, keys[k], deps.fetchImpl)
      } catch (e) {
        // 画像を上げられなかった: 3 回までは wait に戻してやり直す
        log("upload_failed", { nanoid: task.nanoid, error: String(e).slice(0, 200), attempts: Number(task.attempts) })
        if (Number(task.attempts) >= 3) await finishError(deps, task, "画像を読み込めませんでした（コインは返却しました）", "upload_failed")
        else await genlog.execute(`UPDATE video_generation_tasks SET status = 'wait', started_at = NULL WHERE id = $1 AND status = 'generating'`, [task.id])
        break
      }
      const res = await kfFetch(keys[k], "/v1/videos", { method: "POST", body: JSON.stringify(request), headers: { "idempotency-key": `aipictors-video-${task.nanoid}` } }, deps.fetchImpl)
      const job = res.body?.data?.job
      if (res.ok && job?.id) {
        await genlog.execute(`UPDATE video_generation_tasks SET provider_job_id = $2 WHERE id = $1`, [task.id, job.id])
        log("dispatched", { nanoid: task.nanoid, job: job.id, key: k, quote: res.body?.data?.quoted_token_cost ?? null })
        dispatched++
        free--
        continue
      }
      const code = res.body?.code ?? null
      log("dispatch_failed", { nanoid: task.nanoid, status: res.status, code, error: String(res.body?.error ?? "").slice(0, 200), key: k })
      // 401/403（鍵・権限）や残高切れはこちらの設定の問題なので、依頼は失敗にせず待たせる
      if (res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500 || code === "insufficient_balance" || code === "generation_unavailable" || code === "dispatch_disabled") {
        // 一時的なもの: wait に戻して次の機会に（この鍵の枠は今回はここまで）
        await genlog.execute(`UPDATE video_generation_tasks SET status = 'wait', started_at = NULL WHERE id = $1 AND status = 'generating'`, [task.id])
        if (code === "insufficient_balance" || res.status === 401 || res.status === 403) log("needs_attention", { key: k, status: res.status, code })
        break
      }
      if (isBlocked({ errorCode: code })) await recordStrike(genlog, task, code, now)
      await finishError(deps, task, friendlyError(code, null), code)
    }
  }
  return { dispatched }
}

const finishError = async (deps, task, message: string, code: string | null) => {
  await deps.genlog.execute(
    `UPDATE video_generation_tasks SET status = 'error', error = $2, provider_error = $3, finished_at = $4 WHERE id = $1 AND status IN ('wait','generating')`,
    [task.id, message, code, toUtcText(deps.now)],
  )
  await refundVideoGenerationTask(deps, task.nanoid, "生成に失敗").catch((e) => log("refund_failed", { nanoid: task.nanoid, error: String(e) }))
}

const recordStrike = async (genlog, task, code: string | null, now: number) => {
  await genlog.execute(
    `INSERT INTO video_generation_strikes(user_id, task_nanoid, reason, created_at) VALUES ($1, $2, $3, $4)`,
    [String(task.user_id), task.nanoid, code ?? "blocked", toUtcText(now)],
  )
  log("blocked", { nanoid: task.nanoid, user: String(task.user_id), code })
}

/** mp4 を R2 に置いて公開 URL を返す */
const storeVideo = async (env, key: string, task, now: number, fetchImpl = fetch) => {
  const res = await fetchImpl(`${KREATORFLOW_BASE}/v1/jobs/${encodeURIComponent(task.provider_job_id)}/output`, {
    headers: { authorization: `Bearer ${key}`, "user-agent": "aipictors-api/1" },
    signal: AbortSignal.timeout(120_000),
  })
  if (!res.ok || !res.body) throw new Error(`output ${res.status}`)
  // 置き場は保存した月（created_at は D1 の取り方で文字列にも Date にもなるので使わない）
  const ym = new Date(now * 1000).toISOString().slice(0, 7).replace("-", "/")
  const objectKey = `videos/${ym}/${task.nanoid}.mp4`
  // R2 の put は長さが分かるストリームが要るので、いったん読み切る（5〜15 秒の mp4 で数 MB〜20MB ほど）
  const bytes = await res.arrayBuffer()
  await env.GENERATIVE_FILES.put(objectKey, bytes, { httpMetadata: { contentType: "video/mp4", cacheControl: "public, max-age=31536000, immutable" } })
  return { url: `${PUBLIC_FILES_BASE}/${objectKey}`, bytes: bytes.byteLength }
}

/** 1 本の生成中の依頼を KreatorFlow に確かめ、終わっていれば片付ける */
export const syncKreatorflowTask = async (deps: { db; genlog; env; now: number; fetchImpl? }, task) => {
  const keys = kreatorflowKeys(deps.env)
  if (!task?.provider_job_id || keys.length === 0) return "skip"
  const key = keys[keyIndexFor(keys, Number(task.provider_key_index))]
  const res = await kfFetch(key, `/v1/jobs/${encodeURIComponent(task.provider_job_id)}`, {}, deps.fetchImpl)
  const job = res.body?.data?.job
  if (!res.ok || !job) {
    log("poll_failed", { nanoid: task.nanoid, status: res.status, code: res.body?.code ?? null })
    return "poll_failed"
  }
  if (job.status === "completed") {
    try {
      const stored = await storeVideo(deps.env, key, task, deps.now, deps.fetchImpl)
      const updated = await deps.genlog.queryOne(
        `UPDATE video_generation_tasks
            SET status = 'done', result_url = $2, thumb_url = COALESCE(thumb_url, start_image_url), provider_cost = $3, finished_at = $4
          WHERE id = $1 AND status = 'generating' RETURNING nanoid`,
        [task.id, stored.url, Number(job.finalTokenCost ?? 0), toUtcText(deps.now)],
      )
      log("done", { nanoid: task.nanoid, bytes: stored.bytes, tokens: job.finalTokenCost ?? null, updated: Boolean(updated) })
      return "done"
    } catch (e) {
      log("store_failed", { nanoid: task.nanoid, error: String(e) })
      return "store_failed"
    }
  }
  if (job.status === "failed" || job.status === "canceled" || job.status === "blocked") {
    if (isBlocked(job)) await recordStrike(deps.genlog, task, job.errorCode ?? job.status, deps.now)
    log("failed", { nanoid: task.nanoid, status: job.status, code: job.errorCode ?? null, message: String(job.errorMessage ?? "").slice(0, 200) })
    await finishError(deps, task, friendlyError(job.errorCode, job.status), job.errorCode ?? job.status)
    return job.status
  }
  // まだ作っている。長すぎるものは打ち切る
  const started = fromUtcText(task.started_at ?? task.created_at)
  if (started !== null && deps.now - started > STALE_GENERATING_SEC) {
    log("stale", { nanoid: task.nanoid, status: job.status })
    await finishError(deps, task, friendlyError("generation_timeout", null), "stale")
    return "stale"
  }
  return "running"
}

/** cron（1 分ごと）: 生成中を確かめてから、空いた枠に wait を送る */
export const runKreatorflowVideoJobs = async (deps: { db; genlog; env; now: number; fetchImpl? }) => {
  const generating = await deps.genlog.query(
    `SELECT * FROM video_generation_tasks WHERE status = 'generating' AND engine = 'kreatorflow' ORDER BY id LIMIT 20`,
  )
  const results = {}
  for (const task of generating) {
    if (!task.provider_job_id) {
      // 送る途中で落ちた（job id が無い）: 5 分たっていれば wait に戻す
      const started = fromUtcText(task.started_at ?? task.created_at)
      if (started !== null && deps.now - started > 300) {
        await deps.genlog.execute(`UPDATE video_generation_tasks SET status = 'wait', started_at = NULL WHERE id = $1 AND status = 'generating' AND provider_job_id IS NULL`, [task.id])
      }
      continue
    }
    const r = await syncKreatorflowTask(deps, task)
    results[r] = (results[r] ?? 0) + 1
  }
  const dispatch = await dispatchKreatorflowVideos(deps)
  return { synced: results, ...dispatch }
}

/** Webhook: nanoid と署名を確かめ、その依頼だけ確かめてから次を送る */
export const handleKreatorflowWebhook = async (deps: { db; genlog; env; now: number }, nanoid: string, token: string) => {
  const expected = await webhookToken(deps.env, nanoid)
  if (!expected || !tokensEqual(token, expected)) return { ok: false, status: 401 }
  const task = await deps.genlog.queryOne(`SELECT * FROM video_generation_tasks WHERE nanoid = $1 AND engine = 'kreatorflow'`, [nanoid])
  if (!task) return { ok: true, result: "not_found" }
  const result = task.status === "generating" ? await syncKreatorflowTask(deps, task) : "ignored"
  await dispatchKreatorflowVideos(deps)
  return { ok: true, result }
}
