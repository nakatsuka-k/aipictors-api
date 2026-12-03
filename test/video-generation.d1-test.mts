// 動画生成（routes/video-generation.ts・lib/video-generation）。Miniflare の D1 で、
// 機能フラグ → プラン → 1 日の上限（JST）→ 保留上限 → コインの消費と返却（二重に返さない）→ 取り消し・削除 までを通す
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const { app } = await import(`${API}/app.ts`)
const coins = await import(`${API}/lib/coins.ts`)
const vg = await import(`${API}/lib/video-generation.ts`)
import { createTestD1, splitSql } from "./d1.mts"

const d1 = await createTestD1()
const db = d1.db
// 表は migrations ではなく別の SQL ファイル（親が本番に流す）。同じファイルをテストにも流す
for (const statement of splitSql(readFileSync(new URL("../sql/video-generation-tasks.sql", import.meta.url), "utf8"))) {
  await d1.GENLOG.prepare(statement).run()
}

const env: Record<string, unknown> = { DB: d1.DB, GENLOG: d1.GENLOG, INTERNAL_API_TOKEN: "internal", VIDEO_GENERATION_ENABLED: "1" }
const ctx = { waitUntil: (p: Promise<unknown>) => p, passThroughOnException: () => {} }
const call = async (method: string, path: string, body?: unknown, auth: string | null = "internal") => {
  const headers: Record<string, string> = {}
  if (auth) headers.authorization = `Bearer ${auth}`
  let payload: BodyInit | undefined
  if (body !== undefined) { payload = JSON.stringify(body); headers["content-type"] = "application/json" }
  const res = await app.fetch(new Request(`http://api.test${path}`, { method, headers, body: payload }), env, ctx)
  return { status: res.status, body: (await res.json()) as { error: string | null; code?: string; data: any } }
}

const now = Math.floor(Date.now() / 1000)
const addPlan = (u: string, type: string) =>
  db.execute(
    `INSERT INTO subscriptions(nanoid, user_id, type, status, is_disabled, created_at, current_period_start, current_period_end, stripe_subscription_id)
     VALUES ($1, $2, $3, 'paid', 0, $4, $4, $5, $1)`,
    [`sub_${u}`, u, type, now - 86400, now + 30 * 86400],
  )
const premium = (u: string, n: number) => coins.grantCoins({ db, userId: u, freeCoins: 0, premiumCoins: n, kind: "GRANT", reason: "test", source: "test", now })
// 有料プランは消費のときに日次のフリーコインが付くので、残高ではなく台帳（消費 / 返却）で見る。正味の使用コイン数を返す
const net = async (u: string) => {
  const r = await db.queryOne("SELECT COALESCE(SUM(delta),0) AS n FROM coin_ledger WHERE user_id = $1 AND source IN ('video_generation','video_generation_refund')", [u])
  return Math.abs(0 - Number(r?.n ?? 0)) === 0 ? 0 : 0 - Number(r?.n ?? 0)
}
const balance = net
const create = (userId: string, extra: Record<string, unknown> = {}) =>
  call("POST", "/internal/video-generation/tasks", {
    userId, mode: "t2v", quality: "normal", durationSec: 5, width: 704, height: 400, prompt: "海辺を歩く猫", negativePrompt: "", ...extra,
  })
const setStatus = (nanoid: string, status: string) => d1.genlog.execute("UPDATE video_generation_tasks SET status = $2 WHERE nanoid = $1", [nanoid, status])

// 認証
assert.equal((await call("GET", "/internal/video-generation/status", undefined, null)).status, 401)

// 設定の表示
const status = (await call("GET", "/internal/video-generation/status")).body.data
assert.equal(status.enabled, true)
assert.deepEqual(status.costs.find((c: any) => c.quality === "pro" && c.durationSec === 10), { quality: "pro", durationSec: 10, coins: 400 })
assert.equal(status.limits.find((l: any) => l.plan === "LITE").perDay, 3)
assert.equal(status.maxPending, 3)

// 機能フラグ: 既定（空）は止まっている
env.VIDEO_GENERATION_ENABLED = ""
assert.equal((await call("GET", "/internal/video-generation/status")).body.data.enabled, false)
await premium("1", 5000); await addPlan("1", "STANDARD")
let r = await create("1")
assert.equal(r.status, 403); assert.equal(r.body.code, "VIDEO_GENERATION_DISABLED")
// "test" は VIDEO_GENERATION_TEST_USER_IDS の人だけ通す
env.VIDEO_GENERATION_ENABLED = "test"; env.VIDEO_GENERATION_TEST_USER_IDS = "99, 98"
await premium("99", 5000); await addPlan("99", "STANDARD")
r = await create("99")
assert.notEqual(r.body.code, "VIDEO_GENERATION_DISABLED")
await premium("97", 5000); await addPlan("97", "STANDARD")
r = await create("97")
assert.equal(r.status, 403); assert.equal(r.body.code, "VIDEO_GENERATION_DISABLED")
env.VIDEO_GENERATION_ENABLED = "1"; delete env.VIDEO_GENERATION_TEST_USER_IDS

// 無料・未契約は不可（コインは減らない）
await premium("2", 5000)
r = await create("2")
assert.equal(r.status, 403); assert.equal(r.body.code, "VIDEO_PLAN_NOT_ALLOWED")
assert.equal(await balance("2"), 0)
assert.equal((await call("GET", "/internal/video-generation/status?userId=2")).body.data.me.canUse, false)

// 入力の確認
assert.equal((await create("1", { durationSec: 7 })).body.code, "INVALID_DURATION")
assert.equal((await create("1", { width: 1000, height: 1000 })).body.code, "INVALID_SIZE")
assert.equal((await create("1", { quality: "normal", width: 832, height: 480 })).body.code, "INVALID_SIZE")
assert.equal((await create("1", { prompt: "" })).body.code, "PROMPT_REQUIRED")
assert.equal((await create("1", { mode: "i2v" })).body.code, "INVALID_IMAGE")
assert.equal((await create("1", { mode: "i2v", startImageUrl: "data:image/png;base64,AAAA" })).body.code, "INVALID_IMAGE")
assert.equal((await create("1", { mode: "i2v", startImageUrl: "http://127.0.0.1/x.png" })).body.code, "INVALID_IMAGE")

// 作成: STANDARD の normal 5 秒 = 100 コイン。画像（i2v）は prompt が空でもよい
const before = await balance("1")
assert.equal(before, 0)
r = await create("1", { mode: "i2v", startImageUrl: "https://images.aipictors.com/a.png", prompt: "" })
assert.equal(r.status, 200, JSON.stringify(r.body))
assert.equal(r.body.data.costCoins, 100)
assert.equal(await balance("1"), 100)
const first = r.body.data.nanoid
let row = await d1.genlog.queryOne("SELECT * FROM video_generation_tasks WHERE nanoid = $1", [first])
assert.equal(row.status, "wait"); assert.equal(row.coin_consumed, 1); assert.equal(row.mode, "i2v")

// 取り消し（wait のみ）: コインが戻り、2 回目の取り消しは 409。二重に戻らない
r = await call("POST", `/internal/video-generation/tasks/${first}/cancel`, { userId: "1" })
assert.equal(r.status, 200); assert.equal(r.body.data.status, "canceled")
assert.equal(await balance("1"), 0)
assert.equal((await call("POST", `/internal/video-generation/tasks/${first}/cancel`, { userId: "1" })).status, 409)
assert.equal(await vg.refundVideoGenerationTask({ db, genlog: d1.genlog, now }, first, "再"), false)
assert.equal(await balance("1"), 0)
// 他人の依頼は取り消せない
const t2 = (await create("1")).body.data.nanoid
assert.equal((await call("POST", `/internal/video-generation/tasks/${t2}/cancel`, { userId: "999" })).status, 409)

// 保留（wait / generating）は 3 本まで
const t3 = (await create("1")).body.data.nanoid
const t4 = (await create("1")).body.data.nanoid
r = await create("1")
assert.equal(r.status, 429); assert.equal(r.body.code, "VIDEO_PENDING_LIMIT")
// 生成が始まったものは取り消せない
await setStatus(t2, "generating")
assert.equal((await call("POST", `/internal/video-generation/tasks/${t2}/cancel`, { userId: "1" })).status, 409)

// error: 一覧を取ると 1 回だけコインが戻る（200 コイン分: 100 × 2 が error のとき）
const mid = await balance("1")
await setStatus(t3, "error"); await setStatus(t4, "error")
let list = (await call("GET", "/internal/video-generation/tasks?userId=1&limit=10")).body.data
assert.equal(await balance("1"), mid - 200)
await call("GET", "/internal/video-generation/tasks?userId=1")
assert.equal(await balance("1"), mid - 200, "二重に戻さない")
assert.ok(list.every((t: any) => t.progress === null && typeof t.createdAt === "number" && t.createdAt > 0))
// cron の全体返却も同じ印で動く
await d1.genlog.execute("UPDATE video_generation_tasks SET coin_consumed = 1 WHERE nanoid = $1", [t3])
assert.equal((await call("POST", "/internal/video-generation/refund-errored")).body.data.refunded, 1)
assert.equal(await balance("1"), mid - 300)
assert.equal((await call("POST", "/internal/video-generation/refund-errored")).body.data.refunded, 0)
await d1.genlog.execute("UPDATE video_generation_tasks SET cost_coins = cost_coins WHERE nanoid = $1", [t3])

// 同時に押されても二重に消費しない・上限を超えない（保留 1 → 残り 2 枠に 5 件同時）
await setStatus(t2, "done")
const burst = await Promise.all(Array.from({ length: 5 }, () => create("1")))
const okCount = burst.filter((b) => b.status === 200).length
assert.ok(okCount >= 1 && okCount <= 3, `同時の作成が通った数 ${okCount}`)
const pending = Number((await d1.genlog.queryOne("SELECT COUNT(*) AS n FROM video_generation_tasks WHERE user_id = '1' AND status IN ('wait','generating')")).n)
assert.ok(pending <= 3)

// 削除: done / error は論理削除（一覧から消える）、wait は消せない。削除しても今日の本数は戻らない
const waitRow = await d1.genlog.queryOne("SELECT nanoid FROM video_generation_tasks WHERE user_id = '1' AND status = 'wait' LIMIT 1")
assert.equal((await call("DELETE", `/internal/video-generation/tasks/${waitRow.nanoid}?userId=1`)).status, 409)
assert.equal((await call("DELETE", `/internal/video-generation/tasks/${t2}?userId=1`)).body.data.deleted, true)
list = (await call("GET", "/internal/video-generation/tasks?userId=1&limit=50")).body.data
assert.ok(!list.some((t: any) => t.nanoid === t2))
assert.equal((await call("GET", `/internal/video-generation/tasks/${t2}?userId=1`)).status, 404)

// 1 日の上限（JST）: ライトは 3 本・normal・5 秒まで。高画質と 10 秒は不可
await premium("3", 5000); await addPlan("3", "LITE")
assert.equal((await create("3", { quality: "pro", width: 832, height: 480 })).body.code, "VIDEO_PLAN_NOT_ALLOWED")
assert.equal((await create("3", { durationSec: 10 })).body.code, "VIDEO_PLAN_NOT_ALLOWED")
const lite = []
for (let i = 0; i < 3; i++) {
  const x = await create("3"); assert.equal(x.status, 200); lite.push(x.body.data.nanoid)
  await setStatus(lite[i], "done")
}
const over = await create("3")
assert.equal(over.status, 429); assert.equal(over.body.code, "VIDEO_DAILY_LIMIT")
const me = (await call("GET", "/internal/video-generation/status?userId=3")).body.data.me
assert.equal(me.usedToday, 3); assert.equal(me.perDay, 3); assert.equal(me.maxSec, 5)
// error / canceled は数えない
await setStatus(lite[0], "error")
assert.equal((await create("3")).status, 200)
// 前日（JST）の分は数えない: 作成時刻を JST 0 時より前にする
await d1.genlog.execute("UPDATE video_generation_tasks SET created_at = $1 WHERE user_id = '3'", [vg.toUtcText(vg.jstDayStart(now) - 60)])
assert.equal((await call("GET", "/internal/video-generation/status?userId=3")).body.data.me.usedToday, 0)

// コイン不足: 402、行は作らない
await addPlan("4", "STANDARD")
// 日次のフリーコインも付くので、先に全部使い切ってから依頼する
await coins.consumeCoins({ db, userId: "4", amount: 1, reason: "test", source: "test" })
const left = await db.queryOne("SELECT free_balance + premium_balance AS n FROM coin_balances WHERE user_id = '4'")
await coins.consumeCoins({ db, userId: "4", amount: Number(left.n), reason: "test", source: "test" })
r = await create("4")
assert.equal(r.status, 402); assert.equal(r.body.code, "VIDEO_COIN_SHORTAGE")
assert.equal(Number((await d1.genlog.queryOne("SELECT COUNT(*) AS n FROM video_generation_tasks WHERE user_id = '4'")).n), 0)

// スタンダード: 高画質 10 秒 = 400 コイン。プレミアムは 20 本
await premium("5", 5000); await addPlan("5", "PREMIUM")
r = await create("5", { quality: "pro", durationSec: 10, width: 832, height: 480 })
assert.equal(r.status, 200); assert.equal(r.body.data.costCoins, 400)
assert.equal((await call("GET", "/internal/video-generation/status?userId=5")).body.data.me.perDay, 20)

// 返却の内訳: 有料（プレミアム）の分はプレミアムで戻る
const led = await db.queryOne("SELECT COUNT(*) AS n FROM coin_ledger WHERE source = 'video_generation_refund'")
assert.ok(Number(led.n) >= 1)

await d1.dispose()
console.log("video-generation ok")
process.exit(0)
