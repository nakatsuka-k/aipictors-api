// @ts-nocheck -- 他のルートと同じく型は後で付ける
// サイトで LoRA を学習する（lib/lora-training）。
// - /internal/lora-training/*: フロント（userId を渡す）と cron-lora-training（バッチ）向け。INTERNAL_API_TOKEN 認証
// - /internal/lora-training-pod/*: 学習の Pod 向け。バッチごとの使い捨ての合言葉で認証（INTERNAL_API_TOKEN は Pod に渡さない）
import { Hono, type Context } from "hono"
import { getBearer, requireInternalAuth } from "../lib/auth"
import { getDb, getNow } from "../lib/db"
import { json } from "../lib/json"
import {
  LoraTrainingError,
  cancelLoraTrainingJob,
  checkPendingLoraTrainingJobs,
  createLoraTrainingJob,
  getLoraTrainingInfo,
} from "../lib/lora-training"
import {
  authenticatePod,
  claimNextJob,
  createBatch,
  finishBatch,
  finishJob,
  getBatchState,
  podFinished,
  recordBatchPod,
  recordProgress,
  startResultUpload,
  uploadResultPart,
} from "../lib/lora-training/batches"
import { UserModelError } from "../lib/user-models"

type AppContext = Context<{ Bindings: Env }>

const readJson = async (c: AppContext): Promise<Record<string, any>> => {
  try {
    const body = await c.req.json()
    return body && typeof body === "object" && !Array.isArray(body) ? body : {}
  } catch {
    return {}
  }
}

const handle = (fn: (c: AppContext) => Promise<unknown>) => async (c: AppContext) => {
  try {
    const result = await fn(c)
    return result instanceof Response ? result : json({ error: null, data: result })
  } catch (e) {
    if (e instanceof LoraTrainingError || e instanceof UserModelError) {
      return json({ error: e.message, code: e.code }, e.status)
    }
    console.error(JSON.stringify({ event: "lora_training.error", path: c.req.path, error: String(e?.stack ?? e) }))
    return json({ error: "Internal error" }, 500)
  }
}

/** 既存の image-tagger（Cloudflare Containers の Worker）を service binding で呼ぶ */
export const taggerClassify = (env) =>
  env.IMAGE_TAGGER
    ? async (urls: string[]) => {
        const res = await env.IMAGE_TAGGER.fetch("https://image-tagger/classify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ images: urls }),
          signal: AbortSignal.timeout(280_000),
        })
        if (!res.ok) throw new Error(`tagger ${res.status}: ${(await res.text()).slice(0, 200)}`)
        return res.json()
      }
    : null

export const loraTrainingRoutes = new Hono<{ Bindings: Env }>()
loraTrainingRoutes.use("*", requireInternalAuth)

loraTrainingRoutes.get(
  "/info/:userId",
  handle(async (c) => getLoraTrainingInfo({ db: await getDb(c.env), env: c.env, now: getNow() }, c.req.param("userId"))),
)

loraTrainingRoutes.post(
  "/jobs",
  handle(async (c) => {
    const body = await readJson(c)
    const userId = typeof body.userId === "string" ? body.userId : ""
    if (!userId) throw new LoraTrainingError(400, "INVALID_INPUT", "userId が必要です")
    return createLoraTrainingJob({ db: await getDb(c.env), env: c.env, now: getNow() }, userId, body)
  }),
)

loraTrainingRoutes.post(
  "/jobs/:id/cancel",
  handle(async (c) => {
    const body = await readJson(c)
    const userId = typeof body.userId === "string" ? body.userId : ""
    if (!userId) throw new LoraTrainingError(400, "INVALID_INPUT", "userId が必要です")
    return cancelLoraTrainingJob({ db: await getDb(c.env), now: getNow() }, userId, c.req.param("id"))
  }),
)

// 画像の確認を今すぐ回す（ふだんは 5 分ごとの cron）
loraTrainingRoutes.post(
  "/check",
  handle(async (c) =>
    checkPendingLoraTrainingJobs({ db: await getDb(c.env), now: getNow(), classify: taggerClassify(c.env), activity: c.env.SYSTEM_ACTIVITY ?? null }),
  ),
)

// ---- cron-lora-training 向け ----

loraTrainingRoutes.get("/batches/state", handle(async (c) => getBatchState(await getDb(c.env), getNow())))

loraTrainingRoutes.post(
  "/batches",
  handle(async (c) => {
    const body = await readJson(c)
    return createBatch(await getDb(c.env), getNow(), { hours: body.hours, maxCostUsd: body.maxCostUsd })
  }),
)

loraTrainingRoutes.post(
  "/batches/:id/pod",
  handle(async (c) => recordBatchPod(await getDb(c.env), c.req.param("id"), await readJson(c), getNow())),
)

loraTrainingRoutes.post(
  "/batches/:id/finish",
  handle(async (c) =>
    finishBatch(await getDb(c.env), c.env.SYSTEM_ACTIVITY ?? null, c.req.param("id"), await readJson(c), getNow()),
  ),
)

// ---- Pod 向け ----

export const loraTrainingPodRoutes = new Hono<{ Bindings: Env; Variables: { batch: any } }>()

loraTrainingPodRoutes.use("*", async (c, next) => {
  const batch = await authenticatePod(await getDb(c.env), getBearer(c))
  if (!batch) return json({ error: "Unauthorized" }, 401)
  c.set("batch", batch)
  await next()
})

const modelDeps = async (c) => {
  if (!c.env.USER_MODELS) throw new Error("USER_MODELS bucket is not configured")
  return { db: await getDb(c.env), bucket: c.env.USER_MODELS, now: getNow(), activity: c.env.SYSTEM_ACTIVITY ?? null }
}

loraTrainingPodRoutes.post("/next", handle(async (c) => claimNextJob(await getDb(c.env), c.get("batch"), getNow())))

loraTrainingPodRoutes.post(
  "/jobs/:id/progress",
  handle(async (c) => recordProgress(await getDb(c.env), c.get("batch"), c.req.param("id"), await readJson(c), getNow())),
)

loraTrainingPodRoutes.post(
  "/jobs/:id/upload",
  handle(async (c) => startResultUpload(await modelDeps(c), c.get("batch"), c.req.param("id"), await readJson(c))),
)

loraTrainingPodRoutes.put(
  "/jobs/:id/parts/:partNumber",
  handle(async (c) => {
    const length = c.req.header("content-length")
    return uploadResultPart(
      await modelDeps(c),
      c.get("batch"),
      c.req.param("id"),
      Number(c.req.param("partNumber")),
      length === undefined ? null : Number(length),
      c.req.raw.body,
    )
  }),
)

loraTrainingPodRoutes.post(
  "/jobs/:id/finish",
  handle(async (c) => finishJob(await modelDeps(c), c.get("batch"), c.req.param("id"), await readJson(c))),
)

loraTrainingPodRoutes.post(
  "/done",
  handle(async (c) => podFinished(await getDb(c.env), c.get("batch"), await readJson(c), getNow())),
)

loraTrainingPodRoutes.post(
  "/fatal",
  handle(async (c) => podFinished(await getDb(c.env), c.get("batch"), { ...(await readJson(c)), fatal: true }, getNow())),
)
