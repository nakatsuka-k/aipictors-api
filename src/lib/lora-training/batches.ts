// @ts-nocheck -- 他の lib と同じく Db の戻り値は緩く扱う
// まとめ学習 1 回（Pod 1 台）の出入り。
// cron-lora-training: 状態を見る → バッチを作る（合言葉を受け取って Pod の env に渡す）→ Pod の ID を記録 → 終わったら閉じる。
// Pod: 次の依頼を聞く → 学習 → 出来た LoRA を本人のモデルとしてアップロード（lib/user-models/upload.ts をそのまま使う）→ 報告。
import {
  LORA_TRAINING_BASE_MODEL,
  LORA_TRAINING_BASE_MODEL_LABEL,
  LORA_TRAINING_MAX_ATTEMPTS,
  LORA_TRAINING_MINUTES_PER_JOB,
  LoraTrainingError,
  newLoraTrainingId,
  notifyUser,
  refundLoraTraining,
  sha256Hex,
} from "./index"
import {
  abortUserModelUpload,
  completeUserModelUpload,
  createUserModelUpload,
  uploadUserModelPart,
  type UserModelDeps,
} from "../user-models"
import { resolveCoinPlanType } from "../daily-coins"

const KIND_LABEL = { CHARACTER: "キャラクター", OUTFIT: "服装", STYLE: "画風" }

const truncate = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

// ---- cron 向け ----

export const getBatchState = async (db, now: number) => {
  const [queued, active, training, last] = await Promise.all([
    db.queryOne("SELECT COUNT(*) AS n FROM lora_training_jobs WHERE status = 'QUEUED'"),
    db.queryOne("SELECT * FROM lora_training_batches WHERE status IN ('STARTING','RUNNING') ORDER BY created_at DESC LIMIT 1"),
    db.queryOne("SELECT COUNT(*) AS n FROM lora_training_jobs WHERE status = 'TRAINING'"),
    db.queryOne("SELECT created_at, status, pod_id FROM lora_training_batches ORDER BY created_at DESC LIMIT 1"),
  ])
  return {
    now,
    queued: Number(queued?.n ?? 0),
    training: Number(training?.n ?? 0),
    batch: active ? toBatch(active) : null,
    // 最後のバッチ（同じ枠で 2 回始めないために cron が見る）
    last: last ? { createdAt: Number(last.created_at), status: last.status, podId: last.pod_id ?? null } : null,
  }
}

const toBatch = (row) => ({
  id: row.id,
  status: row.status,
  podId: row.pod_id ?? null,
  gpu: row.gpu ?? null,
  costPerHour: row.cost_per_hour === null ? null : Number(row.cost_per_hour),
  deadlineAt: Number(row.deadline_at),
  maxCostUsd: Number(row.max_cost_usd),
  jobCount: Number(row.job_count),
  doneCount: Number(row.done_count),
  failedCount: Number(row.failed_count),
  note: row.note ?? null,
  createdAt: Number(row.created_at),
  startedAt: row.started_at ? Number(row.started_at) : null,
  lastSeenAt: row.last_seen_at ? Number(row.last_seen_at) : null,
  finishedAt: row.finished_at ? Number(row.finished_at) : null,
})

/** バッチを作る。待ちが無い・動いているバッチがあるなら作らない。合言葉はここでだけ返す */
export const createBatch = async (db, now: number, input: { hours: number; maxCostUsd: number }) => {
  const hours = Math.min(12, Math.max(0.5, Number(input.hours) || 6))
  const maxCostUsd = Math.min(20, Math.max(0.1, Number(input.maxCostUsd) || 3))
  const id = newLoraTrainingId()
  const token = `${newLoraTrainingId(24)}${newLoraTrainingId(24)}`
  const rows = await db.query(
    `INSERT INTO lora_training_batches(id, status, token_hash, deadline_at, max_cost_usd, created_at)
     SELECT $1, 'STARTING', $2, $3, $4, $5
      WHERE EXISTS (SELECT 1 FROM lora_training_jobs WHERE status = 'QUEUED')
        AND NOT EXISTS (SELECT 1 FROM lora_training_batches WHERE status IN ('STARTING','RUNNING'))
     RETURNING id`,
    [id, await sha256Hex(token), now + Math.round(hours * 3600), maxCostUsd, now],
  )
  if (rows.length === 0) return null
  return { id, token }
}

export const recordBatchPod = async (db, batchId: string, input: { podId: string; gpu: string; costPerHour: number }, now: number) => {
  await db.execute(
    "UPDATE lora_training_batches SET pod_id = $2, gpu = $3, cost_per_hour = $4, note = NULL WHERE id = $1",
    [batchId, String(input.podId ?? ""), String(input.gpu ?? ""), Number(input.costPerHour) || null],
  )
  return toBatch(await db.queryOne("SELECT * FROM lora_training_batches WHERE id = $1", [batchId]))
}

/**
 * バッチを閉じる（Pod を消したあと cron が呼ぶ）。学習中のまま残った依頼は、やり直せる回数なら待ちに戻し、
 * 超えていたら失敗にしてコインを返す
 */
export const finishBatch = async (db, activity, batchId: string, input: { status: string; note?: string }, now: number) => {
  const status = input.status === "DONE" ? "DONE" : "ABORTED"
  await db.execute(
    "UPDATE lora_training_batches SET status = $2, note = COALESCE($3, note), finished_at = $4 WHERE id = $1 AND status IN ('STARTING','RUNNING')",
    [batchId, status, input.note ? String(input.note).slice(0, 500) : null, now],
  )
  const stuck = await db.query("SELECT * FROM lora_training_jobs WHERE batch_id = $1 AND status = 'TRAINING'", [batchId])
  for (const job of stuck) {
    if (Number(job.attempts) < LORA_TRAINING_MAX_ATTEMPTS) {
      await db.execute(
        "UPDATE lora_training_jobs SET status = 'QUEUED', phase = NULL, batch_id = NULL, updated_at = $2 WHERE id = $1 AND status = 'TRAINING'",
        [job.id, now],
      )
    } else {
      await failJob(db, activity, job, "学習が途中で止まりました", now)
    }
  }
  return toBatch(await db.queryOne("SELECT * FROM lora_training_batches WHERE id = $1", [batchId]))
}

const failJob = async (db, activity, job, error: string, now: number) => {
  const updated = await db.queryOne(
    "UPDATE lora_training_jobs SET status = 'FAILED', error = $2, finished_at = $3, updated_at = $3 WHERE id = $1 AND status IN ('QUEUED','TRAINING') RETURNING id, batch_id",
    [job.id, error.slice(0, 500), now],
  )
  if (!updated) return
  if (updated.batch_id) {
    await db.execute("UPDATE lora_training_batches SET failed_count = failed_count + 1 WHERE id = $1", [updated.batch_id])
  }
  await refundLoraTraining(db, job.id, now, "学習の失敗")
  await notifyUser(activity, job.user_id, `LoRA「${truncate(job.model_name, 40)}」の学習に失敗しました（${truncate(error, 80)}）。コインは返却しました。/models/train`, now)
}

// ---- Pod 向け（Authorization: Bearer <バッチの合言葉>） ----

export const authenticatePod = async (db, token: string | null) => {
  if (!token || token.length < 32) return null
  const row = await db.queryOne(
    "SELECT * FROM lora_training_batches WHERE token_hash = $1 AND status IN ('STARTING','RUNNING') LIMIT 1",
    [await sha256Hex(token)],
  )
  return row ?? null
}

/** 次の依頼を 1 件渡す。締め切り・費用の上限を過ぎていたら渡さない */
export const claimNextJob = async (db, batch, now: number) => {
  await db.execute(
    "UPDATE lora_training_batches SET status = 'RUNNING', started_at = COALESCE(started_at, $2), last_seen_at = $2 WHERE id = $1",
    [batch.id, now],
  )
  const remainingSec = Number(batch.deadline_at) - now
  if (remainingSec < LORA_TRAINING_MINUTES_PER_JOB * 60) return { job: null, reason: "deadline" }
  const costPerHour = Number(batch.cost_per_hour ?? 0)
  if (costPerHour > 0) {
    const startedAt = Number(batch.created_at)
    const spent = ((now - startedAt) / 3600) * costPerHour
    const nextJobCost = (LORA_TRAINING_MINUTES_PER_JOB / 60) * costPerHour
    if (spent + nextJobCost > Number(batch.max_cost_usd)) return { job: null, reason: "cost" }
  }
  const row = await db.queryOne(
    `UPDATE lora_training_jobs
        SET status = 'TRAINING', batch_id = $1, attempts = attempts + 1, phase = 'PREPARING', started_at = $2, updated_at = $2
      WHERE id = (SELECT id FROM lora_training_jobs WHERE status = 'QUEUED' ORDER BY created_at, id LIMIT 1)
        AND status = 'QUEUED'
      RETURNING *`,
    [batch.id, now],
  )
  if (!row) return { job: null, reason: "empty" }
  await db.execute("UPDATE lora_training_batches SET job_count = job_count + 1 WHERE id = $1", [batch.id])
  return {
    job: {
      id: row.id,
      kind: row.kind,
      triggerWord: row.trigger_word,
      modelName: row.model_name,
      images: JSON.parse(row.image_urls),
      minImages: 10,
      // Pod は R2 の読み取り専用キー（generation の Pod と同じもの）で取る
      baseModel: { r2Key: row.base_model || LORA_TRAINING_BASE_MODEL, filename: (row.base_model || LORA_TRAINING_BASE_MODEL).split("/").pop() },
      outputName: `aipictors_lora_${row.id}`,
    },
  }
}

const podJob = async (db, batch, jobId: string) => {
  const job = await db.queryOne("SELECT * FROM lora_training_jobs WHERE id = $1 AND batch_id = $2", [jobId, batch.id])
  if (!job) throw new LoraTrainingError(404, "NOT_FOUND", "job not found")
  return job
}

export const recordProgress = async (db, batch, jobId: string, input: { phase?: string; captions?: any }, now: number) => {
  const job = await podJob(db, batch, jobId)
  const phase = ["PREPARING", "TRAINING", "UPLOADING"].includes(input.phase) ? input.phase : null
  await db.execute("UPDATE lora_training_jobs SET phase = COALESCE($2, phase), updated_at = $3 WHERE id = $1 AND status = 'TRAINING'", [job.id, phase, now])
  if (input.captions && typeof input.captions === "object") {
    let moderation = {}
    try { moderation = JSON.parse(job.moderation ?? "{}") ?? {} } catch {}
    const list = (v) => (Array.isArray(v) ? v.filter((t) => typeof t === "string").slice(0, 60) : [])
    moderation.captions = { pruned: list(input.captions.pruned), common: list(input.captions.common) }
    await db.execute("UPDATE lora_training_jobs SET moderation = $2 WHERE id = $1", [job.id, JSON.stringify(moderation)])
  }
  await db.execute("UPDATE lora_training_batches SET last_seen_at = $2 WHERE id = $1", [batch.id, now])
  return { ok: true }
}

/** 学習のときに付けたタグ（Pod が progress で送る）。moderation の JSON の captions に入れておく */
const readCaptions = (job): { pruned: string[]; common: string[] } => {
  try {
    const captions = JSON.parse(job.moderation ?? "{}")?.captions ?? {}
    const list = (v) => (Array.isArray(v) ? v.filter((t) => typeof t === "string" && t.length > 0 && t.length <= 60).slice(0, 30) : [])
    return { pruned: list(captions.pruned), common: list(captions.common) }
  } catch {
    return { pruned: [], common: [] }
  }
}

/**
 * おすすめのプロンプト。トリガーワードだけだと、学習のときに「トリガーワードに覚えさせた」髪色・目の色などが出にくいので、
 * 覚えさせた特徴（pruned）と、よく出たタグ（common）を足す
 */
export const recommendedPrompt = (job) => {
  const { pruned, common } = readCaptions(job)
  const tags = [...new Set([...pruned, ...common.slice(0, 8)])].filter((t) => t !== job.trigger_word)
  return tags.length === 0 ? null : tags.join(", ")
}

const modelDescription = (job) => {
  const prompt = recommendedPrompt(job)
  const lines = [
    job.description?.trim(),
    `Aipictors の LoRA 学習で作った${KIND_LABEL[job.kind] ?? ""} LoRA です（ベース: Illustrious / NoobAI 系 SDXL）。`,
    `トリガーワード: ${job.trigger_word}`,
    prompt ? `おすすめのプロンプト（学習した画像によく付いていたタグ。髪色や目の色もここで足すと出やすくなります）:\n${job.trigger_word}, ${prompt}` : null,
  ]
  return lines.filter(Boolean).join("\n\n")
}

/** 出来た LoRA のアップロードを始める（本人のモデルとして。上限・ファイルの検証は通常のアップロードと同じ） */
export const startResultUpload = async (deps: UserModelDeps, batch, jobId: string, input: { sha256: string; sizeBytes: number; sampleImageUrl?: string | null }) => {
  const job = await podJob(deps.db, batch, jobId)
  if (job.status !== "TRAINING") throw new LoraTrainingError(409, "INVALID_STATUS", "job is not training")
  const images = JSON.parse(job.image_urls)
  const sample = typeof input.sampleImageUrl === "string" && /^https:\/\/[a-z0-9.-]+\//i.test(input.sampleImageUrl) ? input.sampleImageUrl : null
  const planType = await resolveCoinPlanType(deps.db, job.user_id, null, deps.now)
  const result = await createUserModelUpload(deps, {
    userId: job.user_id,
    planType,
    kind: "LORA",
    filename: `aipictors_lora_${job.id}.safetensors`,
    sha256: input.sha256,
    sizeBytes: input.sizeBytes,
    name: job.model_name,
    description: modelDescription(job),
    baseModel: LORA_TRAINING_BASE_MODEL_LABEL,
    triggerWords: job.trigger_word,
    recommendedWeight: job.kind === "STYLE" ? 0.7 : 0.8,
    rating: job.rating,
    tags: ["LoRA学習", KIND_LABEL[job.kind] ?? "LoRA"],
    thumbnailUrl: sample ?? images[0],
    sampleImageUrls: sample ? [sample] : [],
    isOriginal: true,
    isPrivate: Number(job.is_private ?? 0) === 1,
    recommendedSettings: recommendedPrompt(job) ? { qualityPrompt: `masterpiece, best quality, ${recommendedPrompt(job)}` } : undefined,
  })
  await deps.db.execute("UPDATE lora_training_jobs SET model_id = $2, phase = 'UPLOADING', updated_at = $3 WHERE id = $1", [job.id, result.modelId, deps.now])
  return { modelId: result.modelId, status: result.status, partSize: result.partSize, partCount: result.partCount }
}

export const uploadResultPart = async (deps: UserModelDeps, batch, jobId: string, partNumber: number, contentLength: number | null, body) => {
  const job = await podJob(deps.db, batch, jobId)
  if (!job.model_id) throw new LoraTrainingError(409, "INVALID_STATUS", "upload not started")
  return uploadUserModelPart(deps, { modelId: job.model_id, partNumber, userId: job.user_id, contentLength, body })
}

/** 学習の結果の報告。成功ならアップロードを完了して本人に知らせる。失敗ならコインを返して知らせる */
export const finishJob = async (deps: UserModelDeps & { activity }, batch, jobId: string, input: Record<string, any>) => {
  const { db, now } = deps
  const job = await podJob(db, batch, jobId)
  if (job.status !== "TRAINING") return { status: job.status }
  await db.execute("UPDATE lora_training_batches SET last_seen_at = $2 WHERE id = $1", [batch.id, now])
  if (input.ok === true && job.model_id) {
    try {
      const model = await db.queryOne("SELECT status FROM user_models WHERE id = $1", [job.model_id])
      if (model?.status === "UPLOADING") {
        await completeUserModelUpload(deps, { modelId: job.model_id, userId: job.user_id, parts: input.parts })
      } else if (model?.status !== "READY") {
        throw new Error(`model status ${model?.status ?? "missing"}`)
      }
    } catch (error) {
      await failJob(db, deps.activity, job, `アップロードに失敗しました: ${String(error?.message ?? error)}`, now)
      return { status: "FAILED" }
    }
    await db.execute(
      `UPDATE lora_training_jobs SET status = 'DONE', phase = NULL, train_seconds = $2, finished_at = $3, updated_at = $3 WHERE id = $1`,
      [job.id, Number.isFinite(Number(input.trainSeconds)) ? Math.round(Number(input.trainSeconds)) : null, now],
    )
    await db.execute("UPDATE lora_training_batches SET done_count = done_count + 1 WHERE id = $1", [batch.id])
    await notifyUser(deps.activity, job.user_id, `LoRA「${truncate(job.model_name, 40)}」の学習が終わりました🎉 ${Number(job.is_private ?? 0) === 1 ? "非公開で登録したので、あなただけがすぐ生成に使えます（公開にもできます）。" : "みんなのモデルに登録したので、すぐ生成に使えます。"}トリガーワード: ${job.trigger_word} /models/u/${job.model_id}`, now)
    return { status: "DONE", modelId: job.model_id }
  }
  if (job.model_id) {
    await abortUserModelUpload(deps, { modelId: job.model_id, userId: job.user_id }).catch(() => {})
  }
  const error = typeof input.error === "string" && input.error ? input.error : "学習に失敗しました"
  console.warn(JSON.stringify({ event: "lora_training.job_failed", jobId: job.id, error, log: String(input.log ?? "").slice(-1500) }))
  await failJob(db, deps.activity, job, error, now)
  return { status: "FAILED" }
}

/** Pod が「もう依頼が無い」「準備に失敗した」と言ってきた。cron が次に見たとき Pod を消す */
export const podFinished = async (db, batch, input: { fatal?: boolean; error?: string; log?: string }, now: number) => {
  const note = input.fatal ? `pod fatal: ${String(input.error ?? "").slice(0, 300)}` : "pod done"
  if (input.fatal) console.warn(JSON.stringify({ event: "lora_training.pod_fatal", batchId: batch.id, error: input.error, log: String(input.log ?? "").slice(-2000) }))
  await db.execute("UPDATE lora_training_batches SET note = $2, last_seen_at = $3 WHERE id = $1", [batch.id, note, now])
  return { ok: true }
}
