// 著作権の申請窓口の内部 API。すべて INTERNAL_API_TOKEN 認証（/copyright/admin/ は運営の対応エージェント用 SUPPORT_AGENT_TOKEN でも可）。
// 申立人（ログインなし）・投稿者（ログイン）の確認は呼び出し側（フロントの Remix api ルート）が行い、userId・ip を渡す
import { Hono } from "hono"
import { requireInternalAuth, tokensEqual } from "../lib/auth"
import {
  applyCopyrightAction,
  createCopyrightCounter,
  createCopyrightNotice,
  getCopyrightClaim,
  listCopyrightClaims,
  listDueCounters,
  processPendingCopyrightClaims,
  sendCopyrightMail,
  type CopyrightDeps,
} from "../lib/copyright-claims"
import { getDb, getNow } from "../lib/db"
import { json } from "../lib/json"
import { UserModelError } from "../lib/user-models/common"

export const copyrightRoutes = new Hono<{ Bindings: Env }>()

copyrightRoutes.use("*", async (c, next) => {
  const token = c.req.header("authorization")?.replace(/^Bearer /, "") ?? null
  const agentToken = (c.env as { SUPPORT_AGENT_TOKEN?: string }).SUPPORT_AGENT_TOKEN
  if (c.req.path.includes("/copyright/admin/") && agentToken && tokensEqual(token, agentToken)) return next()
  return requireInternalAuth(c, next)
})

export const copyrightDeps = async (env: Env): Promise<CopyrightDeps> => ({
  db: await getDb(env),
  now: getNow(),
  fetch: (input, init) => fetch(input, init),
  activity: (env as { SYSTEM_ACTIVITY?: D1Database }).SYSTEM_ACTIVITY ?? null,
  civitaiToken: (env as { CIVITAI_API_TOKEN?: string }).CIVITAI_API_TOKEN ?? null,
  mail: (to, subject, body) => sendCopyrightMail(env as { RESEND_API_KEY?: string; RESEND_FROM_EMAIL?: string }, to, subject, body),
})

const readJson = async (c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> => {
  try {
    const body = await c.req.json()
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

const handle = (fn: (c: any) => Promise<unknown>) => async (c: any) => {
  try {
    return json({ error: null, data: await fn(c) })
  } catch (e) {
    if (e instanceof UserModelError) return json({ error: e.message, code: e.code }, e.status)
    throw e
  }
}

const ipOf = (body: Record<string, unknown>) => (typeof body.ip === "string" ? body.ip.slice(0, 64) : null)

// 権利侵害の申し立て（ログイン不要）
copyrightRoutes.post("/notices", handle(async (c) => {
  const body = await readJson(c)
  return createCopyrightNotice(await copyrightDeps(c.env), body, { ip: ipOf(body) })
}))

// 異議申し立て（ログイン中の投稿者。userId は呼び出し側が確かめたもの）
copyrightRoutes.post("/counters", handle(async (c) => {
  const body = await readJson(c)
  return createCopyrightCounter(await copyrightDeps(c.env), body, { ip: ipOf(body), userId: typeof body.userId === "string" ? body.userId : null })
}))

// ---- 運営 ----
copyrightRoutes.get("/admin/claims", handle(async (c) => listCopyrightClaims(await getDb(c.env), {
  status: c.req.query("status"), kind: c.req.query("kind"), limit: c.req.query("limit"), offset: c.req.query("offset"),
})))

copyrightRoutes.get("/admin/claims/:caseNo", handle(async (c) => getCopyrightClaim(await getDb(c.env), c.req.param("caseNo"))))

copyrightRoutes.post("/admin/claims/:caseNo/action", handle(async (c) => {
  const body = await readJson(c)
  const actor = typeof body.actor === "string" && body.actor ? body.actor.slice(0, 60) : "staff"
  return applyCopyrightAction(await copyrightDeps(c.env), c.req.param("caseNo"), body, actor)
}))

// 期限が来た異議申し立て（復元してよいもの）と、運営の確認待ちの数
copyrightRoutes.get("/admin/due", handle(async (c) => {
  const db = await getDb(c.env)
  const now = getNow()
  const needsStaff = await listCopyrightClaims(db, { status: "needs_staff", limit: "100" })
  const waitingCounters = await listCopyrightClaims(db, { status: "counter_waiting", limit: "100" })
  return { now, dueCounters: await listDueCounters(db, now), needsStaff: needsStaff.claims, waitingCounters: waitingCounters.claims }
}))

// 受付済み・確認待ちの申請の自動確認を今すぐ回す
copyrightRoutes.post("/admin/run", handle(async (c) => processPendingCopyrightClaims(await copyrightDeps(c.env), 10)))
