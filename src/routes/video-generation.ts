// @ts-nocheck -- 他のルートと同じく型は後で付ける
// 動画生成（lib/video-generation.ts）。フロント（aipictors-system 経由）向けで、INTERNAL_API_TOKEN 認証。
import { Hono, type Context } from "hono"
import { requireInternalAuth } from "../lib/auth"
import { getDb, getGenlogDb, getNow } from "../lib/db"
import { json } from "../lib/json"
import {
  VideoGenerationError,
  cancelVideoGenerationTask,
  createVideoGenerationTask,
  deleteVideoGenerationTask,
  getVideoGenerationStatus,
  getVideoGenerationTask,
  listVideoGenerationTasks,
  processVideoQueue,
  refundAllErroredVideoTasks,
} from "../lib/video-generation"
import { runKreatorflowVideoJobs } from "../lib/kreatorflow-video"
import { runGrokVideoJobs } from "../lib/grok-video"
import { taggerClassify } from "./lora-training"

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
    if (e instanceof VideoGenerationError) return json({ error: e.message, code: e.code }, e.status)
    console.error(JSON.stringify({ event: "video_generation.error", path: c.req.path, error: String(e?.stack ?? e) }))
    return json({ error: "Internal error" }, 500)
  }
}

const requireUserId = (value: unknown) => {
  const userId = value === undefined || value === null ? "" : String(value).trim()
  if (!userId) throw new VideoGenerationError(400, "INVALID_USER", "userId が必要です")
  return userId
}

const deps = async (c: AppContext) => ({
  db: await getDb(c.env),
  genlog: await getGenlogDb(c.env),
  env: c.env,
  now: getNow(),
  classify: taggerClassify(c.env),
  waitUntil: (p: Promise<unknown>) => {
    try {
      c.executionCtx.waitUntil(p)
    } catch {
      // テストなど executionCtx が無いとき
    }
  },
})

export const videoGenerationRoutes = new Hono<{ Bindings: Env }>()
videoGenerationRoutes.use("*", requireInternalAuth)

// 画面の設定（?userId=&planType= を付けると本人の今日の本数・使える範囲も返す）
videoGenerationRoutes.get(
  "/status",
  handle(async (c) => {
    const userId = c.req.query("userId")
    return getVideoGenerationStatus(await deps(c), userId ? { userId, planType: c.req.query("planType") } : undefined)
  }),
)

videoGenerationRoutes.post(
  "/tasks",
  handle(async (c) => {
    const body = await readJson(c)
    const created = await createVideoGenerationTask(await deps(c), { ...body, userId: requireUserId(body.userId) })
    return { nanoid: created.nanoid, costCoins: created.costCoins, task: created.task }
  }),
)

videoGenerationRoutes.get(
  "/tasks",
  handle(async (c) => {
    const userId = requireUserId(c.req.query("userId"))
    const before = Number(c.req.query("beforeId"))
    return listVideoGenerationTasks(await deps(c), userId, {
      limit: Number(c.req.query("limit")) || 20,
      beforeId: Number.isFinite(before) && before > 0 ? before : null,
      offset: Number(c.req.query("offset")) || 0,
    })
  }),
)

// 今すぐ画像の確認・外部 API への送信・生成中の確認を回す（ふだんは 1 分ごとの cron）
videoGenerationRoutes.post(
  "/dispatch",
  handle(async (c) => {
    const d = await deps(c)
    const queue = await processVideoQueue(d)
    return { queue, grok: await runGrokVideoJobs(d), legacy: await runKreatorflowVideoJobs(d) }
  }),
)

// cron 用: error になった依頼のコインを返す
videoGenerationRoutes.post(
  "/refund-errored",
  handle(async (c) => ({ refunded: await refundAllErroredVideoTasks(await deps(c)) })),
)

videoGenerationRoutes.get(
  "/tasks/:nanoid",
  handle(async (c) => {
    const task = await getVideoGenerationTask(await deps(c), requireUserId(c.req.query("userId")), c.req.param("nanoid"))
    if (!task) return json({ error: "Not found" }, 404)
    return task
  }),
)

videoGenerationRoutes.post(
  "/tasks/:nanoid/cancel",
  handle(async (c) => {
    const body = await readJson(c)
    return cancelVideoGenerationTask(await deps(c), requireUserId(body.userId ?? c.req.query("userId")), c.req.param("nanoid"))
  }),
)

videoGenerationRoutes.delete(
  "/tasks/:nanoid",
  handle(async (c) => {
    const body = await readJson(c)
    return { deleted: await deleteVideoGenerationTask(await deps(c), requireUserId(c.req.query("userId") ?? body.userId), c.req.param("nanoid")) }
  }),
)
