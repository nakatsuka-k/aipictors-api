// 動画生成（routes/video-generation.ts・lib/video-generation・lib/kreatorflow-video）。Miniflare の D1 で、
// 機能フラグ → 入力・内容の確認 → 1 日の上限（JST）→ 保留上限 → 無料枠 → プレミアムコインの消費と返却（二重に返さない）
// → 画像の確認 → 外部 API（KreatorFlow、fetch を差し替え）への送信・完了・失敗・審査の拒否 → 取り消し・削除 までを通す
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const { app } = await import(`${API}/app.ts`)
const coins = await import(`${API}/lib/coins.ts`)
const vg = await import(`${API}/lib/video-generation.ts`)
const gv = await import(`${API}/lib/grok-video.ts`)
import { createTestD1, splitSql } from "./d1.mts"

const d1 = await createTestD1()
const db = d1.db
// 表は migrations ではなく別の SQL ファイル（親が本番に流す）。同じファイルをテストにも流す
for (const file of ["video-generation-tasks.sql", "video-generation-kreatorflow.sql"]) {
  for (const statement of splitSql(readFileSync(new URL(`../sql/${file}`, import.meta.url), "utf8"))) {
    await d1.GENLOG.prepare(statement).run()
  }
}

// R2 の代わり
const r2: Record<string, { bytes: number; type: string }> = {}
const env: Record<string, unknown> = {
  DB: d1.DB,
  GENLOG: d1.GENLOG,
  INTERNAL_API_TOKEN: "internal",
  VIDEO_GENERATION_ENABLED: "1",
  VIDEO_KICK_ON_CREATE: "0", // 作成直後の送信（本物の fetch）はテストでは止め、下で fetch を差し替えて呼ぶ
  GENERATIVE_FILES: { put: async (key: string, bytes: ArrayBuffer, opts: any) => { r2[key] = { bytes: bytes.byteLength, type: opts?.httpMetadata?.contentType } } },
}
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
// 正味の使用コイン数（消費 - 返却）
const net = async (u: string) => {
  const r = await db.queryOne("SELECT COALESCE(SUM(delta),0) AS n FROM coin_ledger WHERE user_id = $1 AND source IN ('video_generation','video_generation_refund')", [u])
  return 0 - Number(r?.n ?? 0)
}
const premiumBalance = async (u: string) => Number((await db.queryOne("SELECT premium_balance AS n FROM coin_balances WHERE user_id = $1", [u]))?.n ?? 0)
const create = (userId: string, extra: Record<string, unknown> = {}) =>
  call("POST", "/internal/video-generation/tasks", {
    userId, mode: "t2v", quality: "normal", durationSec: 5, aspect: "16:9", prompt: "海辺を歩く猫", negativePrompt: "", ...extra,
  })
const task = (nanoid: string) => d1.genlog.queryOne("SELECT * FROM video_generation_tasks WHERE nanoid = $1", [nanoid])
const setStatus = (nanoid: string, status: string) => d1.genlog.execute("UPDATE video_generation_tasks SET status = $2 WHERE nanoid = $1", [nanoid, status])

// 認証
assert.equal((await call("GET", "/internal/video-generation/status", undefined, null)).status, 401)

// 設定の表示: 標準 20 コイン/秒（5/10/15 秒）、高画質 32 コイン/秒（10 秒まで）
const status = (await call("GET", "/internal/video-generation/status")).body.data
assert.equal(status.enabled, true)
assert.deepEqual(status.costs.find((c: any) => c.quality === "normal" && c.durationSec === 15), { quality: "normal", durationSec: 15, coins: 300 })
assert.deepEqual(status.costs.find((c: any) => c.quality === "pro" && c.durationSec === 10), { quality: "pro", durationSec: 10, coins: 1200 })
assert.equal(status.costs.find((c: any) => c.quality === "pro" && c.durationSec === 15).coins, 1800)
assert.equal(status.limits.find((l: any) => l.plan === "LITE").freePerMonth, 3)
assert.equal(status.premiumOnly, true)
assert.equal(status.maxPending, 3)

// 機能フラグ: 空は止まっている、"test" は指定の人だけ
env.VIDEO_GENERATION_ENABLED = ""
assert.equal((await call("GET", "/internal/video-generation/status")).body.data.enabled, false)
await premium("1", 5000); await addPlan("1", "STANDARD")
let r = await create("1")
assert.equal(r.status, 403); assert.equal(r.body.code, "VIDEO_GENERATION_DISABLED")
env.VIDEO_GENERATION_ENABLED = "test"; env.VIDEO_GENERATION_TEST_USER_IDS = "99, 98"
await premium("97", 5000)
assert.equal((await create("97")).body.code, "VIDEO_GENERATION_DISABLED")
env.VIDEO_GENERATION_ENABLED = "1"; delete env.VIDEO_GENERATION_TEST_USER_IDS

// 入力・内容の確認（コインは減らない）
assert.equal((await create("1", { durationSec: 7 })).body.code, "INVALID_DURATION")
assert.equal((await create("1", { aspect: "5:4" })).body.code, "INVALID_SIZE")
assert.equal((await create("1", { prompt: "" })).body.code, "PROMPT_REQUIRED")
assert.equal((await create("1", { prompt: "女の子が服を脱ぐ" })).body.code, "PROMPT_NOT_ALLOWED")
assert.equal((await create("1", { prompt: "a nude girl dancing" })).body.code, "PROMPT_NOT_ALLOWED")
assert.equal((await create("1", { prompt: "ｴﾛい動き" })).body.code, "PROMPT_NOT_ALLOWED")
assert.equal((await create("1", { mode: "i2v" })).body.code, "INVALID_IMAGE")
assert.equal((await create("1", { mode: "i2v", startImageUrl: "data:image/png;base64,AAAA" })).body.code, "INVALID_IMAGE")
assert.equal((await create("1", { mode: "i2v", startImageUrl: "https://example.com/x.png" })).body.code, "INVALID_IMAGE")
assert.equal(await net("1"), 0)
// 古い画面の幅×高さ（704x400）からも縦横が決まる
r = await create("1", { aspect: undefined, width: 400, height: 704, useFreeSlot: false })
assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.data.task.aspect, "9:16"); assert.equal(r.body.data.task.width, 720)
await call("POST", `/internal/video-generation/tasks/${r.body.data.nanoid}/cancel`, { userId: "1" })
assert.equal(await net("1"), 0)
// 2:3 などの縦横も選べる（幅×高さは目安の大きさ）
r = await create("1", { aspect: "2:3", useFreeSlot: false })
assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.data.task.aspect, "2:3"); assert.equal(r.body.data.task.width, 720); assert.equal(r.body.data.task.height, 1080)
await call("POST", `/internal/video-generation/tasks/${r.body.data.nanoid}/cancel`, { userId: "1" })
assert.equal(await net("1"), 0)

// 無料枠: スタンダードは月 10 本（標準・5 秒）。先に無料枠を使い、コインは減らない
r = await create("1")
assert.equal(r.status, 200, JSON.stringify(r.body))
assert.equal(r.body.data.costCoins, 0); assert.equal(r.body.data.task.isFree, true)
assert.equal(await net("1"), 0)
let me = (await call("GET", "/internal/video-generation/status?userId=1")).body.data.me
assert.equal(me.freePerMonth, 10); assert.equal(me.freeUsedThisMonth, 1); assert.equal(me.freeLeftThisMonth, 9)
const freeTask = r.body.data.nanoid
// 10 秒・高画質は無料枠の対象外 → プレミアムコイン（10 秒 200 / 高画質 5 秒 600）
r = await create("1", { durationSec: 10 })
assert.equal(r.body.data.costCoins, 200); assert.equal(r.body.data.task.isFree, false)
r = await create("1", { quality: "pro" })
assert.equal(r.body.data.costCoins, 600)
assert.equal(await net("1"), 800)
// 保留（wait / generating）は 3 本まで
assert.equal((await create("1")).body.code, "VIDEO_PENDING_LIMIT")

// 払いはプレミアムコインだけ: 日次のフリーコインが残っていても使わない
await addPlan("4", "PREMIUM")
await coins.consumeCoins({ db, userId: "4", amount: 1, reason: "test", source: "test" }) // 日次のフリーコインを付ける
r = await create("4", { durationSec: 10 })
assert.equal(r.status, 402); assert.equal(r.body.code, "VIDEO_COIN_SHORTAGE")
assert.equal(Number((await d1.genlog.queryOne("SELECT COUNT(*) AS n FROM video_generation_tasks WHERE user_id = '4'")).n), 0)

// 無料プラン: 無料枠なし・プレミアムコインで作れる
await premium("2", 1000)
r = await create("2")
assert.equal(r.status, 200); assert.equal(r.body.data.costCoins, 100)
assert.equal((await call("GET", "/internal/video-generation/status?userId=2")).body.data.me.freeLeftThisMonth, 0)

// ---- 外部 API（xAI）: fetch を差し替える ----
const xjobs: Record<string, any> = {}
const sent: any[] = []
let busy = false
const fakeFetch = async (url: string, init: RequestInit = {}) => {
  const u = new URL(url)
  if (u.hostname === "vidgen.x.ai") return new Response(new Uint8Array(1234), { status: 200, headers: { "content-type": "video/mp4" } })
  if (u.pathname === "/v1/videos/generations" && init.method === "POST") {
    if (busy) return new Response(JSON.stringify({ error: "rate limited" }), { status: 429 })
    const body = JSON.parse(String(init.body))
    if (String(body.prompt).includes("拒否される")) return new Response(JSON.stringify({ code: "permission_denied", error: "blocked" }), { status: 403 })
    sent.push({ body, auth: (init.headers as any).authorization })
    const id = `req_${sent.length}`
    xjobs[id] = { status: "pending", progress: 10 }
    return new Response(JSON.stringify({ request_id: id }), { status: 200 })
  }
  const m = /^\/v1\/videos\/([^/]+)$/.exec(u.pathname)
  if (m) return new Response(JSON.stringify(xjobs[m[1]] ?? { status: "failed" }), { status: 200 })
  return new Response("not found", { status: 404 })
}
env.XAI_VIDEO_API_KEY = "xai_test_key"
const deps = () => ({ db, genlog: d1.genlog, env, now, fetchImpl: fakeFetch, classify: null })

// 送る: 標準は lite の 720p、高画質は 1.5 の 1080p。鍵は本文に入れない。ユーザーは匿名化して渡す
let out = await gv.runGrokVideoJobs(deps())
assert.equal(out.dispatched, 4)
const freeSent = sent.find((x) => x.body.duration === 5 && x.body.model === "grok-imagine-video-1.5-lite")
assert.equal(freeSent.body.resolution, "720p"); assert.equal(freeSent.body.aspect_ratio, "16:9")
assert.equal(freeSent.auth, "Bearer xai_test_key")
assert.ok(!JSON.stringify(sent.map((x) => x.body)).includes("xai_test_key"), "キーを本文に入れない")
assert.match(freeSent.body.user, /^u_[0-9a-f]{24}$/)
const proSent = sent.find((x) => x.body.model === "grok-imagine-video-1.5")
assert.equal(proSent.body.resolution, "1080p")
assert.equal((await task(freeTask)).status, "generating")
// 生成中はそのまま
out = await gv.runGrokVideoJobs(deps())
assert.equal(out.synced.running, 4)

// 完了: mp4 を R2 に置いて done、費用（ドル）を残す
const firstJob = (await task(freeTask)).provider_job_id
xjobs[firstJob] = { status: "done", video: { url: "https://vidgen.x.ai/x.mp4", duration: 5, respect_moderation: true }, usage: { cost_in_usd_ticks: 1600000000 } }
await gv.runGrokVideoJobs(deps())
let row = await task(freeTask)
assert.equal(row.status, "done")
assert.match(row.result_url, /^https:\/\/generative-files\.aipictors\.com\/videos\/\d{4}\/\d{2}\/[a-z0-9]+\.mp4$/)
assert.equal(r2[row.result_url.replace("https://generative-files.aipictors.com/", "")].type, "video/mp4")
assert.equal(Number(row.provider_cost), 0.16)

// 失敗: error にしてコインを返す（二重に返さない）
const tenRow = await d1.genlog.queryOne("SELECT * FROM video_generation_tasks WHERE user_id = '1' AND duration_sec = 10")
xjobs[tenRow.provider_job_id] = { status: "failed", error: { code: "internal_error", message: "x" } }
const beforeFail = await net("1")
await gv.runGrokVideoJobs(deps())
row = await task(tenRow.nanoid)
assert.equal(row.status, "error"); assert.match(row.error, /返却/)
assert.equal(await net("1"), beforeFail - 200)
await gv.runGrokVideoJobs(deps())
assert.equal(await net("1"), beforeFail - 200, "二重に返さない")

// 審査の拒否（respect_moderation=false）: error・返却・記録。3 回続くと 7 日使えない
const proRow = await d1.genlog.queryOne("SELECT * FROM video_generation_tasks WHERE user_id = '1' AND quality = 'pro'")
xjobs[proRow.provider_job_id] = { status: "done", video: { url: "", respect_moderation: false }, usage: { cost_in_usd_ticks: 500000000 } }
await gv.runGrokVideoJobs(deps())
assert.equal((await task(proRow.nanoid)).status, "error")
assert.match((await task(proRow.nanoid)).error, /審査/)
assert.equal(Number((await d1.genlog.queryOne("SELECT COUNT(*) AS n FROM video_generation_strikes WHERE user_id = '1'")).n), 1)
for (let i = 0; i < 2; i++) await d1.genlog.execute("INSERT INTO video_generation_strikes(user_id, task_nanoid, reason, created_at) VALUES ('1', 'x', 'moderation', $1)", [vg.toUtcText(now - 3600)])
me = (await call("GET", "/internal/video-generation/status?userId=1")).body.data.me
assert.equal(me.canUse, false); assert.ok(me.suspendedUntil > now)
assert.equal((await create("1")).body.code, "VIDEO_SUSPENDED")
await d1.genlog.execute("DELETE FROM video_generation_strikes WHERE user_id = '1'")

// 作成時の 403 も審査の拒否として扱う
const deny = (await create("2", { useFreeSlot: false, prompt: "拒否される場面" })).body.data.nanoid
await gv.runGrokVideoJobs(deps())
assert.equal((await task(deny)).status, "error"); assert.match((await task(deny)).provider_error, /^blocked/)
await d1.genlog.execute("DELETE FROM video_generation_strikes")

// 生成中のまま 15 分を過ぎたら打ち切って返す
const staleTask = (await create("2", { useFreeSlot: false })).body.data.nanoid
await d1.genlog.execute("UPDATE video_generation_tasks SET status = 'generating', provider_job_id = 'req_stale', started_at = $2 WHERE nanoid = $1", [staleTask, vg.toUtcText(now - 16 * 60)])
xjobs.req_stale = { status: "pending" }
await gv.syncGrokTask(deps(), await task(staleTask))
assert.equal((await task(staleTask)).status, "error")
// 送る途中で落ちた（request id なし）は 3 分で wait に戻す
const lostTask = (await create("2", { useFreeSlot: false })).body.data.nanoid
await d1.genlog.execute("UPDATE video_generation_tasks SET status = 'generating', started_at = $2 WHERE nanoid = $1", [lostTask, vg.toUtcText(now - 4 * 60)])
await d1.genlog.execute("UPDATE video_generation_tasks SET status = 'done' WHERE status = 'wait'")
busy = true
await gv.runGrokVideoJobs(deps())
assert.equal((await task(lostTask)).status, "wait")
busy = false
await setStatus(lostTask, "canceled")

// 429 なら wait に戻す
busy = true
const w = await create("1", { useFreeSlot: false })
await d1.genlog.execute("UPDATE video_generation_tasks SET status = 'done' WHERE status = 'generating'")
await gv.runGrokVideoJobs(deps())
assert.equal((await task(w.body.data.nanoid)).status, "wait")
busy = false
await setStatus(w.body.data.nanoid, "canceled")

// 通信の失敗（タイムアウトなど）は wait に戻してやり直し、3 回で失敗にしてコインを返す。429 は試行に数えない
await d1.genlog.execute("UPDATE video_generation_tasks SET status = 'done' WHERE status IN ('wait','generating')")
const flaky = await create("1", { useFreeSlot: false })
const flakyNano = flaky.body.data.nanoid
const beforeFlaky = await net("1")
const throwingDeps = { ...deps(), fetchImpl: async () => { throw new Error("timeout") } }
for (let i = 1; i <= 3; i++) {
  await gv.dispatchGrokVideos(throwingDeps)
  assert.equal((await task(flakyNano)).status, "wait", `通信失敗 ${i} 回目は wait に戻す`)
  assert.equal(Number((await task(flakyNano)).attempts), i)
}
await gv.dispatchGrokVideos(throwingDeps)
row = await task(flakyNano)
assert.equal(row.status, "error"); assert.equal(row.provider_error, "dispatch_attempts_exceeded")
assert.equal(await net("1"), beforeFlaky - 100, "3 回で失敗にして、引いたコインを返す")
busy = true
const calm = (await create("1", { useFreeSlot: false })).body.data.nanoid
for (let i = 0; i < 5; i++) await gv.dispatchGrokVideos(deps())
assert.equal((await task(calm)).status, "wait", "429 は何度でも待つ")
assert.equal(Number((await task(calm)).attempts), 0)
busy = false
await setStatus(calm, "canceled")

// 返却はプレミアムとフリーを 1 回で付ける（どちらも付くか、どちらも付かない）
{
  const rn = "refundboth"
  await d1.genlog.execute(
    `INSERT INTO video_generation_tasks(nanoid, user_id, mode, quality, duration_sec, width, height, status, engine, coin_consumed, free_spent, premium_spent) VALUES ($1, '7', 't2v', 'normal', 5, 1280, 720, 'error', 'grok', 1, 30, 70)`,
    [rn],
  )
  assert.equal(await vg.refundVideoGenerationTask({ db, genlog: d1.genlog, now }, rn, "テスト"), true)
  assert.equal(await vg.refundVideoGenerationTask({ db, genlog: d1.genlog, now }, rn, "テスト"), false)
  const lots = await db.query("SELECT coin_type, remaining, expires_at FROM coin_lots WHERE user_id = '7' ORDER BY coin_type")
  assert.deepEqual(lots.map((l) => [l.coin_type, Number(l.remaining)]), [["FREE", 30], ["PREMIUM", 70]])
  assert.equal(lots.find((l) => l.coin_type === "PREMIUM").expires_at, null)
  assert.equal(Number(lots.find((l) => l.coin_type === "FREE").expires_at), now + 7 * 86400)
}

// 画像から: 画像を確かめるまで送らない。G 以外は error・返却。画像は URL のまま渡す
await premium("6", 1000); await addPlan("6", "LITE")
const imgOkRes = (await create("6", { mode: "i2v", startImageUrl: "https://generative-files.aipictors.com/ok.png", prompt: "", useFreeSlot: false })).body.data
assert.equal(imgOkRes.task.startImageUrl, "https://generative-files.aipictors.com/ok.png", "元画像を返す（同じ画像からもう一度作る用）")
const imgOk = imgOkRes.nanoid
const imgNg = (await create("6", { mode: "i2v", startImageUrl: "https://generative-files.aipictors.com/ng.png", prompt: "", useFreeSlot: false })).body.data.nanoid
assert.equal((await task(imgOk)).moderation, null)
const sentBefore = sent.length
await gv.dispatchGrokVideos(deps())
assert.equal(sent.length, sentBefore, "確認前は送らない")
const classify = async (urls: string[]) => ({
  images: urls.map((u) => (u.endsWith("ok.png") ? { url: u, level: "G", scores: { explicit: 0.01, questionable: 0.1 } } : { url: u, level: "R18", scores: { explicit: 0.9 } })),
})
const beforeImg = await net("6")
await vg.processVideoQueue({ ...deps(), classify })
assert.equal((await task(imgOk)).moderation, "ok")
assert.equal((await task(imgOk)).status, "generating")
assert.deepEqual(sent.at(-1).body.image, { url: "https://generative-files.aipictors.com/ok.png" })
assert.equal(sent.at(-1).body.prompt.length > 0, true, "プロンプトが空でも既定の指示を送る")
row = await task(imgNg)
assert.equal(row.status, "error"); assert.match(row.moderation, /^rejected:/); assert.match(row.error, /全年齢/)
assert.equal(await net("6"), beforeImg - 100)
// 画像の確認でも際どさのスコアが高いものは断る
const { judgeVideoImage } = await import(`${API}/lib/video-safety.ts`)
assert.equal(judgeVideoImage({ level: "G", scores: { questionable: 0.5 } }).ok, false)
assert.equal(judgeVideoImage({ level: "R15", scores: {} }).ok, false)
assert.equal(judgeVideoImage({ error: "x" }).ok, false)

// 取り消し（wait のみ）・削除（終わったもののみ）
const c1 = (await create("2", { useFreeSlot: false })).body.data.nanoid
assert.equal((await call("POST", `/internal/video-generation/tasks/${c1}/cancel`, { userId: "999" })).status, 409)
r = await call("POST", `/internal/video-generation/tasks/${c1}/cancel`, { userId: "2" })
assert.equal(r.body.data.status, "canceled")
assert.equal((await call("DELETE", `/internal/video-generation/tasks/${freeTask}?userId=1`)).body.data.deleted, true)
assert.equal((await call("GET", `/internal/video-generation/tasks/${freeTask}?userId=1`)).status, 404)

// 1 日の上限（JST）: ライトは 10 本。error / canceled は数えない
for (let i = 0; i < 12; i++) {
  await d1.genlog.execute(
    `INSERT INTO video_generation_tasks(nanoid, user_id, mode, quality, duration_sec, width, height, status, engine) VALUES ($1, '6', 't2v', 'normal', 5, 1280, 720, $2, 'kreatorflow')`,
    [`lim${i}`, i < 10 ? "done" : "error"],
  )
}
assert.equal((await create("6")).body.code, "VIDEO_DAILY_LIMIT")

await d1.dispose()
console.log("video-generation ok")
process.exit(0)
