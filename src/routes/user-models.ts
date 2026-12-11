// ユーザーモデル（LoRA / チェックポイント）の内部 API。すべて INTERNAL_API_TOKEN 認証。
// ユーザー認証は呼び出し側（フロントの Remix api ルート）が行い、userId を渡す。
import { Hono, type Context } from "hono"
import { requireInternalAuth } from "../lib/auth"
import { getDb, getNow } from "../lib/db"
import { json } from "../lib/json"
import {
  UserModelError,
  abortUserModelUpload,
  completeUserModelUpload,
  createUserModelUpload,
  deleteUserModel,
  disableUserModel,
  enableUserModel,
  listUserModelReports,
  reportUserModel,
  setUserModelRatingByAdmin,
  getUserModel,
  getUserModelFileResponse,
  listMyUserModels,
  listUserModels,
  listFavoriteUserModels,
  setUserModelFavorite,
  markUserModelUsed,
  publishUserModel,
  updateUserModel,
  uploadUserModelPart,
  verifyUserModelFile,
  type UserModelDeps,
} from "../lib/user-models"
import {
  cancelUserModelImport,
  getUserModelImportStatus,
  findCivitaiBySha256,
  previewUserModelImport,
  startUserModelImport,
  backfillLicenseRules,
  type ImportSourceDeps,
  type StartImportWorkflow,
} from "../lib/user-model-imports"
import { reclassifyOtherUserModels } from "../lib/user-models/reclassify"
import { checkPendingUserModelRatings } from "../lib/user-model-rating-check"
import { taggerClassify } from "./lora-training"

type Bindings = Env
type AppContext = Context<{ Bindings: Bindings }>

export type GetUserModelDeps = (c: AppContext) => Promise<UserModelDeps>

const defaultDeps: GetUserModelDeps = async (c) => {
  if (!c.env.USER_MODELS) throw new Error("USER_MODELS bucket is not configured")
  return { db: await getDb(c.env), bucket: c.env.USER_MODELS, now: getNow() }
}

export type GetUserModelImportDeps = (c: AppContext) => ImportSourceDeps & { startWorkflow: StartImportWorkflow | null }

const defaultImportDeps: GetUserModelImportDeps = (c) => {
  const workflow = c.env.USER_MODEL_IMPORTS
  return {
    fetch: (input, init) => fetch(input, init),
    civitaiToken: c.env.CIVITAI_API_TOKEN ?? null,
    geminiApiKey: c.env.GEMINI_API_KEY ?? null,
    startWorkflow: workflow
      ? async (params) => {
          await workflow.create({ id: params.modelId, params })
        }
      : null,
  }
}

// 登録者へのお知らせを書く先（aipictors-system の activity。バインドが無い環境では知らせない）
const activityOf = (c: AppContext) => (c.env as { SYSTEM_ACTIVITY?: D1Database }).SYSTEM_ACTIVITY ?? null

const param = (c: AppContext, name: string) => c.req.param(name) ?? ""

const readJson = async (c: AppContext): Promise<Record<string, unknown>> => {
  try {
    const body = await c.req.json()
    return body && typeof body === "object" && !Array.isArray(body) ? body : {}
  } catch {
    return {}
  }
}

const handle = (fn: (c: AppContext) => Promise<Response | unknown>) => async (c: AppContext) => {
  try {
    const result = await fn(c)
    return result instanceof Response ? result : json({ error: null, data: result })
  } catch (e) {
    if (e instanceof UserModelError) {
      return json({ error: e.message, code: e.code }, e.status)
    }
    throw e
  }
}

export const createUserModelsRoutes = (
  getDeps: GetUserModelDeps = defaultDeps,
  getImportDeps: GetUserModelImportDeps = defaultImportDeps,
) => {
  const routes = new Hono<{ Bindings: Bindings }>()
  routes.use("*", requireInternalAuth)

  // ---- URL（Civitai）からの取り込み ----
  routes.post(
    "/imports/preview",
    handle(async (c) => {
      const { db } = await getDeps(c)
      return previewUserModelImport({ db, ...getImportDeps(c) }, await readJson(c))
    }),
  )

  routes.post(
    "/imports",
    handle(async (c) => startUserModelImport({ ...(await getDeps(c)), ...getImportDeps(c) }, await readJson(c))),
  )

  // 説明欄の利用ルールを Civitai から取り直す（運営が呼ぶ。?dryRun=1、?limit=、?offset=、?id=）
  routes.post(
    "/license-rules/backfill",
    handle(async (c) => {
      const { db } = await getDeps(c)
      return backfillLicenseRules(
        { db, ...getImportDeps(c) },
        {
          limit: Number(c.req.query("limit") ?? 10),
          offset: Number(c.req.query("offset") ?? 0),
          dryRun: c.req.query("dryRun") === "1",
          id: c.req.query("id") ?? null,
        },
      )
    }),
  )

  // ベースモデルが「その他」のモデルを、系統の一覧（lib/user-models/base-models.ts）で分類し直す。
  // 新しい系統を足したあとに運営が呼ぶ（?dryRun=1 で変更せず確認、?limit=、?id=）。出典の名前と safetensors のヘッダーで判定する
  routes.post(
    "/base-models/reclassify",
    handle(async (c) => {
      const { db, bucket, now } = await getDeps(c)
      return reclassifyOtherUserModels(
        { db, bucket, now },
        {
          limit: Number(c.req.query("limit") ?? 20),
          dryRun: c.req.query("dryRun") === "1",
          id: c.req.query("id") ?? null,
        },
      )
    }),
  )

  routes.get(
    "/imports/:id",
    handle(async (c) => {
      const { db } = await getDeps(c)
      return getUserModelImportStatus(db, param(c, "id"), c.req.query("userId"))
    }),
  )

  routes.post(
    "/imports/:id/cancel",
    handle(async (c) => {
      const body = await readJson(c)
      return cancelUserModelImport(await getDeps(c), param(c, "id"), body.userId ?? c.req.query("userId"))
    }),
  )

  routes.post(
    "/uploads",
    handle(async (c) => {
      const importDeps = getImportDeps(c)
      return createUserModelUpload(
        {
          ...(await getDeps(c)),
          findBySha256: (sha256) => findCivitaiBySha256(importDeps, sha256),
        },
        await readJson(c),
      )
    }),
  )

  routes.put(
    "/uploads/:modelId/parts/:partNumber",
    handle(async (c) => {
      const length = c.req.header("content-length")
      return uploadUserModelPart(await getDeps(c), {
        modelId: param(c, "modelId"),
        partNumber: Number(param(c, "partNumber")),
        userId: c.req.query("userId") ?? null,
        contentLength: length === undefined || length === "" ? null : Number(length),
        body: c.req.raw.body,
      })
    }),
  )

  routes.post(
    "/uploads/:modelId/complete",
    handle(async (c) => {
      const body = await readJson(c)
      return completeUserModelUpload(await getDeps(c), {
        modelId: param(c, "modelId"),
        userId: typeof body.userId === "string" ? body.userId : null,
        parts: body.parts,
      })
    }),
  )

  routes.post(
    "/uploads/:modelId/abort",
    handle(async (c) => {
      const body = await readJson(c)
      return abortUserModelUpload(await getDeps(c), {
        modelId: param(c, "modelId"),
        userId: typeof body.userId === "string" ? body.userId : null,
      })
    }),
  )

  routes.get(
    "/",
    handle(async (c) => {
      const { db } = await getDeps(c)
      return listUserModels(db, {
        kind: c.req.query("kind"),
        q: c.req.query("q"),
        baseModel: c.req.query("baseModel"),
        sort: c.req.query("sort"),
        ratings: c.req.query("ratings"),
        userId: c.req.query("userId"),
        tag: c.req.query("tag"),
        offset: c.req.query("offset"),
        limit: c.req.query("limit"),
      })
    }),
  )

  routes.get(
    "/reports",
    handle(async (c) => {
      const { db } = await getDeps(c)
      return listUserModelReports(db, { offset: c.req.query("offset"), limit: c.req.query("limit") })
    }),
  )

  routes.post(
    "/:id/report",
    handle(async (c) => {
      const { db, now } = await getDeps(c)
      return reportUserModel(db, param(c, "id"), await readJson(c), now, { activity: activityOf(c) })
    }),
  )

  // 年齢区分の自動の判定を今すぐ回す（ふだんは 5 分ごとの cron）。{ preview: true, offset } は書かずに全モデルの判定を返す
  routes.post(
    "/rating-check",
    handle(async (c) => {
      const { db, now } = await getDeps(c)
      const body = await readJson(c)
      return checkPendingUserModelRatings(
        { db, now, classify: taggerClassify(c.env), activity: activityOf(c), source: getImportDeps(c) },
        typeof body.limit === "number" ? body.limit : 3,
        { preview: body.preview === true, offset: typeof body.offset === "number" ? body.offset : 0 },
      )
    }),
  )

  // 運営が年齢区分を決める / 決定を外す（{ rating } / { unlock: true }）
  routes.post(
    "/:id/rating",
    handle(async (c) => {
      const { db, now } = await getDeps(c)
      return setUserModelRatingByAdmin(db, param(c, "id"), await readJson(c), now)
    }),
  )

  routes.post(
    "/:id/disable",
    handle(async (c) => {
      const { db, now } = await getDeps(c)
      return disableUserModel(db, param(c, "id"), await readJson(c), now)
    }),
  )

  routes.post(
    "/:id/enable",
    handle(async (c) => {
      const { db, now } = await getDeps(c)
      return enableUserModel(db, param(c, "id"), now)
    }),
  )

  // お気に入りのモデル（モデルライブラリの星）。/:id より前に置く
  routes.get(
    "/favorites/:userId",
    handle(async (c) => {
      const { db } = await getDeps(c)
      return listFavoriteUserModels(db, param(c, "userId"))
    }),
  )

  routes.post(
    "/:id/favorite",
    handle(async (c) => {
      const { db, now } = await getDeps(c)
      const body = await readJson(c)
      return setUserModelFavorite(db, param(c, "id"), body.userId, body.favorite, now)
    }),
  )

  routes.get(
    "/mine/:userId",
    handle(async (c) => {
      const { db, now } = await getDeps(c)
      return listMyUserModels(db, param(c, "userId"), c.req.query("planType"), now)
    }),
  )

  routes.get(
    "/:id/file",
    handle(async (c) => getUserModelFileResponse(await getDeps(c), param(c, "id"), c.req.header("range") ?? null)),
  )

  routes.post(
    "/:id/used",
    handle(async (c) => {
      const { db, now } = await getDeps(c)
      const body = await readJson(c)
      return markUserModelUsed(db, param(c, "id"), body.count, now)
    }),
  )

  routes.post(
    "/:id/verify",
    handle(async (c) => {
      const { db, now } = await getDeps(c)
      const body = await readJson(c)
      return verifyUserModelFile(db, param(c, "id"), body.sha256, now)
    }),
  )

  routes.get(
    "/:id",
    handle(async (c) => {
      const { db } = await getDeps(c)
      return getUserModel(db, param(c, "id"), c.req.query("viewerUserId"))
    }),
  )

  routes.post(
    "/:id/publish",
    handle(async (c) => {
      const { db, now } = await getDeps(c)
      return publishUserModel(db, param(c, "id"), (await readJson(c)).userId, now)
    }),
  )

  routes.patch(
    "/:id",
    handle(async (c) => {
      const { db, now } = await getDeps(c)
      return updateUserModel(db, param(c, "id"), await readJson(c), now)
    }),
  )

  routes.delete(
    "/:id",
    handle(async (c) => {
      const body = await readJson(c)
      return deleteUserModel(await getDeps(c), param(c, "id"), body.userId ?? c.req.query("userId"))
    }),
  )

  return routes
}

export const userModelsRoutes = createUserModelsRoutes()
