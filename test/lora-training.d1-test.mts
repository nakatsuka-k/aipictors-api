// サイトで LoRA を学習する（routes/lora-training.ts・lib/lora-training）。Miniflare の D1 と簡易 R2 モックで、
// 申し込み → コイン → 画像の確認 → バッチ → Pod の取り出し → 本人のモデルとして登録 → 失敗の返却 までを通す
import assert from "node:assert/strict"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const { app } = await import(`${API}/app.ts`)
const coins = await import(`${API}/lib/coins.ts`)
const lt = await import(`${API}/lib/lora-training/index.ts`)
import { createTestD1 } from "./d1.mts"

const d1 = await createTestD1()
const db = d1.db

const readAll = async (value: any) => new Uint8Array(await new Response(value).arrayBuffer())
class MockBucket {
  objects = new Map<string, Uint8Array>()
  uploads = new Map<string, { key: string; parts: Map<number, Uint8Array> }>()
  seq = 0
  async createMultipartUpload(key: string) {
    const uploadId = `up${++this.seq}`
    this.uploads.set(uploadId, { key, parts: new Map() })
    return { key, uploadId }
  }
  resumeMultipartUpload(key: string, uploadId: string) {
    const get = () => {
      const u = this.uploads.get(uploadId)
      if (!u || u.key !== key) throw new Error("NoSuchUpload")
      return u
    }
    return {
      uploadPart: async (partNumber: number, value: any) => {
        const bytes = await readAll(value)
        get().parts.set(partNumber, bytes)
        return { partNumber, etag: `etag-${partNumber}-${bytes.length}` }
      },
      complete: async (parts: Array<{ partNumber: number }>) => {
        const u = get()
        const chunks = parts.map((p) => u.parts.get(p.partNumber)!)
        const out = new Uint8Array(chunks.reduce((n, b) => n + b.length, 0))
        let o = 0
        for (const b of chunks) { out.set(b, o); o += b.length }
        this.objects.set(key, out)
        this.uploads.delete(uploadId)
        return { key, size: out.length }
      },
      abort: async () => { this.uploads.delete(uploadId) },
    }
  }
  async get(key: string) { const b = this.objects.get(key); return b ? { size: b.length, body: new Blob([b]).stream() } : null }
  async delete(key: string) { this.objects.delete(key) }
}

// 判定サーバーの代わり。URL に "nsfwchild" があれば子どもに見える R18、"photo" があれば実写
const taggerCalls: number[] = []
const IMAGE_TAGGER = {
  fetch: async (_url: string, init: any) => {
    const { images } = JSON.parse(init.body)
    taggerCalls.push(images.length)
    return Response.json({
      images: images.map((url: string) => ({
        url,
        level: url.includes("nsfwchild") ? "R18" : url.includes("r15") ? "R15" : "G",
        scores: { child: url.includes("nsfwchild") ? 0.9 : 0.1, realistic: url.includes("photo") ? 0.9 : 0.05 },
      })),
    })
  },
}
const notifications: any[] = []
const SYSTEM_ACTIVITY = {
  prepare: (sql: string) => ({ bind: (...args: unknown[]) => ({ run: async () => { notifications.push({ sql, args }) } }) }),
}
const bucket = new MockBucket()
const env: Record<string, unknown> = {
  DB: d1.DB, GENLOG: d1.GENLOG, USER_MODELS: bucket, INTERNAL_API_TOKEN: "internal",
  LORA_TRAINING_ENABLED: "1", LORA_TRAINING_USER_IDS: "", IMAGE_TAGGER, SYSTEM_ACTIVITY,
  // コインの流れを見るため、毎月の無料枠は最後の節まで止めておく
  LORA_TRAINING_FREE_SLOTS_OFF: "1",
}
const ctx = { waitUntil: (p: Promise<unknown>) => p, passThroughOnException: () => {} }
const call = async (method: string, path: string, body?: unknown, auth: string | null = "internal", raw?: Uint8Array) => {
  const headers: Record<string, string> = {}
  if (auth) headers.authorization = `Bearer ${auth}`
  let payload: BodyInit | undefined
  if (raw) { payload = raw; headers["content-length"] = String(raw.length) } else if (body !== undefined) { payload = JSON.stringify(body); headers["content-type"] = "application/json" }
  const res = await app.fetch(new Request(`http://api.test${path}`, { method, headers, body: payload }), env, ctx)
  return { status: res.status, body: (await res.json()) as { error: string | null; code?: string; data: any } }
}

const now = Math.floor(Date.now() / 1000)
const addSub = (u: string) =>
  db.execute(
    `INSERT INTO subscriptions(nanoid, user_id, type, status, is_disabled, created_at, current_period_start, current_period_end, stripe_subscription_id)
     VALUES ($1, $2, 'LITE', 'paid', 0, $3, $3, $4, $1)`,
    [`sub_${u}`, u, now - 86400, now + 30 * 86400],
  )
const premium = async (u: string, n: number) => coins.grantCoins({ db, userId: u, freeCoins: 0, premiumCoins: n, kind: "GRANT", reason: "test", source: "test", now })
// 有料プランは日次のフリーコインが先に使われるので、使った量は依頼の行、返した量は台帳で見る
const spent = async (jobId: string) => {
  const row = await db.queryOne("SELECT free_spent + premium_spent AS n FROM lora_training_jobs WHERE id = $1", [jobId])
  return Number(row.n)
}
const refunded = async (u: string) => {
  const row = await db.queryOne("SELECT COALESCE(SUM(delta),0) AS n FROM coin_ledger WHERE user_id = $1 AND source = 'lora_training_refund'", [u])
  return Number(row.n)
}
const images = (n: number, tag = "ok") => Array.from({ length: n }, (_, i) => `https://images.aipictors.com/lora/${tag}-${i}.webp`)
const input = (extra: Record<string, unknown> = {}) => ({
  userId: "101", kind: "CHARACTER", modelName: "ソラネ", triggerWord: "sorane_aip", imageUrls: images(20), consent: true, ...extra,
})

// ---- 時刻の計算 ----
const jst = (s: string) => Math.floor(Date.parse(`${s}+09:00`) / 1000)
assert.equal(lt.nextLoraTrainingRunAt(jst("2026-12-03T10:00:00")), jst("2026-12-03T15:00:00"))
assert.equal(lt.nextLoraTrainingRunAt(jst("2026-12-03T21:00:00")), jst("2026-12-04T03:00:00"))
assert.equal(lt.nextLoraTrainingRunAt(jst("2026-12-03T02:59:59")), jst("2026-12-03T03:00:00"))
assert.equal(lt.estimateStartAt(1, jst("2026-12-03T10:00:00"), false), jst("2026-12-03T15:00:00"))
assert.equal(lt.estimateStartAt(lt.jobsPerBatch() + 1, jst("2026-12-03T10:00:00"), false), jst("2026-12-03T21:00:00"))

// ---- 申し込み ----
// 無料プランは使えない
await premium("101", 2000)
assert.equal((await call("POST", "/internal/lora-training/jobs", input())).body.code, "PLAN_REQUIRED")
// 運営のテスト用アカウントは無料プランでも申し込める
env.LORA_TRAINING_TEST_USER_IDS = "100"
await premium("100", 600)
const testJob = await call("POST", "/internal/lora-training/jobs", input({ userId: "100" }))
assert.equal(testJob.status, 200, JSON.stringify(testJob.body))
assert.equal((await call("POST", `/internal/lora-training/jobs/${testJob.body.data.id}/cancel`, { userId: "100" })).body.data.status, "CANCELED")
env.LORA_TRAINING_TEST_USER_IDS = ""
await addSub("101")
// 入力の確認
assert.equal((await call("POST", "/internal/lora-training/jobs", input({ consent: false }))).body.code, "CONSENT_REQUIRED")
assert.equal((await call("POST", "/internal/lora-training/jobs", input({ imageUrls: images(10) }))).body.code, "IMAGE_COUNT")
assert.equal((await call("POST", "/internal/lora-training/jobs", input({ triggerWord: "ソラネ" }))).body.code, "INVALID_TRIGGER")
assert.equal((await call("POST", "/internal/lora-training/jobs", input({ imageUrls: [...images(19), "https://evil.example/x.png"] }))).body.code, "INVALID_IMAGE")
// 公開前の絞り込み
env.LORA_TRAINING_USER_IDS = "999"
assert.equal((await call("POST", "/internal/lora-training/jobs", input())).status, 403)
env.LORA_TRAINING_USER_IDS = ""

const created = await call("POST", "/internal/lora-training/jobs", input())
assert.equal(created.status, 200, JSON.stringify(created.body))
assert.equal(created.body.data.status, "CHECKING")
// 公開範囲の既定は公開
assert.equal(created.body.data.isPrivate, false)
assert.equal(Number((await db.queryOne("SELECT is_private AS p FROM lora_training_jobs WHERE id = $1", [created.body.data.id])).p), 0)
const jobA = created.body.data.id
assert.equal(await spent(jobA), 450)

// 2 件目は R18 の子どもに見える画像（確認で却下・返却）
const rejected = (await call("POST", "/internal/lora-training/jobs", input({ imageUrls: [...images(19), "https://images.aipictors.com/lora/nsfwchild.webp"] }))).body.data.id
// 1 日 2 回まで
assert.equal((await call("POST", "/internal/lora-training/jobs", input())).body.code, "USER_DAILY_LIMIT")

// 画像の確認（cron と同じ処理）
const checked = await call("POST", "/internal/lora-training/check")
assert.equal(checked.body.data.checked, 2)
assert.deepEqual(taggerCalls, [20, 20])
const rows = Object.fromEntries((await db.query("SELECT id, status, refunded_at FROM lora_training_jobs")).map((r: any) => [r.id, r]))
assert.equal(rows[jobA].status, "QUEUED")
assert.equal(rows[rejected].status, "REJECTED")
assert.ok(rows[rejected].refunded_at)
assert.equal(await refunded("101"), 450)
assert.match(String(notifications.at(-1).args[1]), /受け付けられませんでした/)
// 却下された分は 1 日の回数に数えない
const third = await call("POST", "/internal/lora-training/jobs", input({ modelName: "取り消す" }))
assert.equal(third.status, 200)
// 待ちのうちは取り消せて全額返る
const canceled = await call("POST", `/internal/lora-training/jobs/${third.body.data.id}/cancel`, { userId: "101" })
assert.equal(canceled.body.data.status, "CANCELED")
assert.equal(await refunded("101"), 900)
assert.equal((await call("POST", `/internal/lora-training/jobs/${third.body.data.id}/cancel`, { userId: "101" })).status, 409)
// 他人の依頼は取り消せない
assert.equal((await call("POST", `/internal/lora-training/jobs/${jobA}/cancel`, { userId: "102" })).status, 409)

// 表示
const info = await call("GET", "/internal/lora-training/info/101")
assert.equal(info.body.data.eligible, true)
assert.equal(info.body.data.queueLength, 1)
const shown = info.body.data.jobs.find((j: any) => j.id === jobA)
assert.equal(shown.queuePosition, 1)
assert.ok(shown.estimatedStartAt >= info.body.data.nextRunAt)

// ---- バッチ ----
// 2 人目の依頼（学習に失敗する役）
await addSub("102"); await premium("102", 600)
const jobB = (await call("POST", "/internal/lora-training/jobs", input({ userId: "102", kind: "STYLE", triggerWord: "style_b" }))).body.data.id
await call("POST", "/internal/lora-training/check")
const state = await call("GET", "/internal/lora-training/batches/state")
assert.equal(state.body.data.queued, 2)
assert.equal(state.body.data.batch, null)
const batch = (await call("POST", "/internal/lora-training/batches", { hours: 6, maxCostUsd: 3 })).body.data
assert.match(batch.token, /^[0-9a-z]{48}$/)
// 動いているバッチがあれば作らない
assert.equal((await call("POST", "/internal/lora-training/batches", { hours: 6, maxCostUsd: 3 })).body.data, null)
await call("POST", `/internal/lora-training/batches/${batch.id}/pod`, { podId: "pod1", gpu: "RTX 4090", costPerHour: 0.34 })

// Pod: 合言葉が違えば 401。INTERNAL_API_TOKEN でも入れない
assert.equal((await call("POST", "/internal/lora-training-pod/next", {}, "wrong-token-wrong-token-wrong-token")).status, 401)
assert.equal((await call("POST", "/internal/lora-training-pod/next", {}, "internal")).status, 401)
const pod = (method: string, path: string, body?: unknown, raw?: Uint8Array) => call(method, `/internal/lora-training-pod${path}`, body, batch.token, raw)

const next1 = await pod("POST", "/next", {})
assert.equal(next1.body.data.job.id, jobA)
assert.equal(next1.body.data.job.images.length, 20)
assert.equal(next1.body.data.job.baseModel.filename, "oneObsession_15Noobai.safetensors")
await pod("POST", `/jobs/${jobA}/progress`, { phase: "TRAINING" })

// 出来た LoRA（テスト用の小さな safetensors）を本人のモデルとしてアップロード
const HEADER_LEN = 512
const total = 4096
const file = new Uint8Array(total)
new DataView(file.buffer).setBigUint64(0, BigInt(HEADER_LEN), true)
const header = JSON.stringify({ __metadata__: { ss_network_module: "networks.lora", ss_base_model_version: "sdxl_base_v1-0" }, "lora_unet_x.lora_down.weight": { dtype: "U8", shape: [total - 8 - HEADER_LEN], data_offsets: [0, total - 8 - HEADER_LEN] } }).padEnd(HEADER_LEN, " ")
file.set(new TextEncoder().encode(header), 8)
const sha256 = Buffer.from(await crypto.subtle.digest("SHA-256", file)).toString("hex")
const up = await pod("POST", `/jobs/${jobA}/upload`, { sha256, sizeBytes: total, sampleImageUrl: "https://images.aipictors.com/sample.png" })
assert.equal(up.status, 200, JSON.stringify(up.body))
assert.equal(up.body.data.partCount, 1)
const part = await pod("PUT", `/jobs/${jobA}/parts/1`, undefined, file)
assert.equal(part.status, 200, JSON.stringify(part.body))
const fin = await pod("POST", `/jobs/${jobA}/finish`, { ok: true, parts: [part.body.data], trainSeconds: 1200 })
assert.equal(fin.body.data.status, "DONE")
const model = await db.queryOne("SELECT * FROM user_models WHERE id = $1", [fin.body.data.modelId])
assert.equal(model.user_id, "101")
assert.equal(model.status, "READY")
assert.equal(model.kind, "LORA")
assert.equal(model.trigger_words, "sorane_aip")
assert.equal(model.base_model, "NOOBAI")
assert.equal(model.thumbnail_url, "https://images.aipictors.com/sample.png")
assert.equal(model.is_original, 1)
assert.equal(Number(model.is_private), 0)
assert.match(String(notifications.at(-1).args[1]), /みんなのモデルに登録/)
assert.deepEqual(bucket.objects.get(`models/${sha256}.safetensors`), file)
assert.match(String(notifications.at(-1).args[1]), /学習が終わりました/)

// 2 件目は Pod が失敗を報告 → 失敗にしてコインを返す
const next2 = await pod("POST", "/next", {})
assert.equal(next2.body.data.job.id, jobB)
assert.equal((await pod("POST", `/jobs/${jobB}/finish`, { ok: false, error: "使える画像が 3 枚しかありません" })).body.data.status, "FAILED")
assert.equal(await refunded("102"), 450)
// もう無い
assert.equal((await pod("POST", "/next", {})).body.data.reason, "empty")
await pod("POST", "/done", {})

// ---- Pod が途中で止まった: 学習中の依頼は待ちに戻る（2 回目で失敗・返却） ----
await addSub("103"); await premium("103", 600)
const jobC = (await call("POST", "/internal/lora-training/jobs", input({ userId: "103" }))).body.data.id
await call("POST", "/internal/lora-training/check")
const closed = await call("POST", `/internal/lora-training/batches/${batch.id}/finish`, { status: "DONE" })
assert.equal(closed.body.data.status, "DONE")
assert.equal(closed.body.data.doneCount, 1)
assert.equal(closed.body.data.failedCount, 1)
// 閉じたバッチの合言葉はもう使えない
assert.equal((await pod("POST", "/next", {})).status, 401)
for (let attempt = 1; attempt <= 2; attempt++) {
  const b = (await call("POST", "/internal/lora-training/batches", { hours: 6, maxCostUsd: 3 })).body.data
  const n = await call("POST", "/internal/lora-training-pod/next", {}, b.token)
  assert.equal(n.body.data.job.id, jobC)
  await call("POST", `/internal/lora-training/batches/${b.id}/finish`, { status: "ABORTED", note: "pod lost" })
  const row = await db.queryOne("SELECT status, attempts, refunded_at FROM lora_training_jobs WHERE id = $1", [jobC])
  assert.equal(row.status, attempt === 1 ? "QUEUED" : "FAILED")
  if (attempt === 2) assert.ok(row.refunded_at)
}

// 締め切りが近いバッチは依頼を渡さない
const jobD = (await call("POST", "/internal/lora-training/jobs", input({ userId: "103", modelName: "D" }))).body.data.id
await call("POST", "/internal/lora-training/check")
const late = (await call("POST", "/internal/lora-training/batches", { hours: 6, maxCostUsd: 3 })).body.data
await db.execute("UPDATE lora_training_batches SET deadline_at = $2 WHERE id = $1", [late.id, now + 600])
assert.equal((await call("POST", "/internal/lora-training-pod/next", {}, late.token)).body.data.reason, "deadline")
assert.equal((await db.queryOne("SELECT status FROM lora_training_jobs WHERE id = $1", [jobD])).status, "QUEUED")

// ---- 非公開で申し込んだ LoRA は非公開のモデルとして登録される ----
assert.equal((await call("POST", "/internal/lora-training/jobs", input({ userId: "104", isPrivate: "yes" }))).body.code, "INVALID_VISIBILITY")
await addSub("104"); await premium("104", 600)
const jobP = (await call("POST", "/internal/lora-training/jobs", input({ userId: "104", isPrivate: true, triggerWord: "private_p" }))).body.data
assert.equal(jobP.isPrivate, true)
await call("POST", "/internal/lora-training/check")
await call("POST", `/internal/lora-training/batches/${late.id}/finish`, { status: "ABORTED", note: "next" })
const pb = (await call("POST", "/internal/lora-training/batches", { hours: 6, maxCostUsd: 3 })).body.data
const podP = (method: string, path: string, body?: unknown, raw?: Uint8Array) => call(method, `/internal/lora-training-pod${path}`, body, pb.token, raw)
// 待ちの順は同じ秒だと決まらない。jobD を取ったら失敗にして、jobP が来るまで進める
let picked = (await podP("POST", "/next", {})).body.data.job
if (picked.id !== jobP.id) {
  assert.equal(picked.id, jobD)
  await podP("POST", `/jobs/${jobD}/finish`, { ok: false, error: "テスト" })
  picked = (await podP("POST", "/next", {})).body.data.job
}
assert.equal(picked.id, jobP.id)
const file2 = new Uint8Array(file)
file2[total - 1] = 7 // sha256 を変える（本体の 1 バイト）
const sha2 = Buffer.from(await crypto.subtle.digest("SHA-256", file2)).toString("hex")
const upP = await podP("POST", `/jobs/${jobP.id}/upload`, { sha256: sha2, sizeBytes: total })
assert.equal(upP.status, 200, JSON.stringify(upP.body))
const partP = await podP("PUT", `/jobs/${jobP.id}/parts/1`, undefined, file2)
const finP = await podP("POST", `/jobs/${jobP.id}/finish`, { ok: true, parts: [partP.body.data], trainSeconds: 100 })
assert.equal(finP.body.data.status, "DONE", JSON.stringify(finP.body))
const privModelId = finP.body.data.modelId
assert.equal(Number((await db.queryOne("SELECT is_private AS p FROM user_models WHERE id = $1", [privModelId])).p), 1)
assert.match(String(notifications.at(-1).args[1]), /非公開で登録/)
// 本人だけが取得できる。他人・requesterId なしは 404、一覧にも出ない
const um = (method: string, path: string, body?: unknown) => call(method, `/internal/user-models${path}`, body)
assert.equal((await um("GET", `/${privModelId}?viewerUserId=104`)).body.data.isPrivate, true)
assert.equal((await um("GET", `/${privModelId}?viewerUserId=105`)).status, 404)
assert.equal((await um("GET", `/${privModelId}`)).status, 404)
assert.ok(!(await um("GET", "")).body.data.models.some((m: any) => m.id === privModelId))
assert.ok(!(await um("GET", "?userId=104")).body.data.models.some((m: any) => m.id === privModelId))
assert.ok((await um("GET", "/mine/104")).body.data.models.some((m: any) => m.id === privModelId && m.isPrivate))
// 他人は公開できない・本人が公開すると一覧に出る・公開したら戻せない（PATCH でも）
assert.equal((await um("POST", `/${privModelId}/publish`, { userId: "105" })).status, 403)
assert.equal((await um("PATCH", `/${privModelId}`, { userId: "104", isPrivate: true })).status, 200)
assert.equal((await um("POST", `/${privModelId}/publish`, { userId: "104" })).body.data.isPrivate, false)
assert.equal(Number((await db.queryOne("SELECT is_private AS p FROM lora_training_jobs WHERE id = $1", [jobP.id])).p), 0)
assert.ok((await um("GET", "")).body.data.models.some((m: any) => m.id === privModelId))
assert.equal((await um("GET", `/${privModelId}`)).status, 200)
const back = await um("PATCH", `/${privModelId}`, { userId: "104", isPrivate: true })
assert.equal(back.status, 409)
assert.equal(back.body.code, "ALREADY_PUBLIC")
assert.equal(Number((await db.queryOne("SELECT is_private AS p FROM user_models WHERE id = $1", [privModelId])).p), 0)

// ---- 毎月の無料枠（ライト 1 回・スタンダード 2 回） ----
env.LORA_TRAINING_FREE_SLOTS_OFF = ""
assert.equal(lt.jstMonthStart(jst("2026-12-03T10:00:00")), jst("2026-12-01T00:00:00"))
assert.equal(lt.jstMonthStart(jst("2026-12-01T00:30:00")), jst("2026-12-01T00:00:00"))
assert.equal(lt.jstMonthStart(jst("2026-11-30T23:59:59")), jst("2026-11-01T00:00:00"))
const addPlan = (u: string, type: string) =>
  db.execute(
    `INSERT INTO subscriptions(nanoid, user_id, type, status, is_disabled, created_at, current_period_start, current_period_end, stripe_subscription_id)
     VALUES ($1, $2, $3, 'paid', 0, $4, $4, $5, $1)`,
    [`sub_${u}`, u, type, now - 86400, now + 30 * 86400],
  )
const coinCost = async (jobId: string) => Number((await db.queryOne("SELECT coin_cost AS c FROM lora_training_jobs WHERE id = $1", [jobId])).c)
// ライト: 1 回目は無料、2 回目は 450 コイン（有料プランは 10% 引き）
await addPlan("201", "LITE"); await premium("201", 600)
assert.equal((await call("GET", "/internal/lora-training/info/201")).body.data.freeSlotsLeft, 1)
const lite1 = (await call("POST", "/internal/lora-training/jobs", input({ userId: "201" }))).body.data
assert.equal(lite1.coinCost, 0)
assert.equal(await spent(lite1.id), 0)
const liteInfo = (await call("GET", "/internal/lora-training/info/201")).body.data
assert.equal(liteInfo.freeSlotsPerMonth, 1)
assert.equal(liteInfo.freeSlotsLeft, 0)
// 無料枠の依頼を取り消すと枠が戻る（コインの返却はない）
await call("POST", `/internal/lora-training/jobs/${lite1.id}/cancel`, { userId: "201" })
assert.equal(await refunded("201"), 0)
assert.equal((await call("GET", "/internal/lora-training/info/201")).body.data.freeSlotsLeft, 1)
const lite2 = (await call("POST", "/internal/lora-training/jobs", input({ userId: "201" }))).body.data
assert.equal(await coinCost(lite2.id), 0)
const lite3 = (await call("POST", "/internal/lora-training/jobs", input({ userId: "201" }))).body.data
assert.equal(await coinCost(lite3.id), 450)
assert.equal(await spent(lite3.id), 450)
// スタンダード: 2 回まで無料
await addPlan("202", "STANDARD")
const std1 = (await call("POST", "/internal/lora-training/jobs", input({ userId: "202" }))).body.data
const std2 = (await call("POST", "/internal/lora-training/jobs", input({ userId: "202" }))).body.data
assert.equal(await coinCost(std1.id), 0)
assert.equal(await coinCost(std2.id), 0)
assert.equal((await call("GET", "/internal/lora-training/info/202")).body.data.freeSlotsLeft, 0)
// 無料プランは枠なし
assert.equal((await call("GET", "/internal/lora-training/info/203")).body.data.freeSlotsPerMonth, 0)

console.log("lora-training ok")
await d1.dispose()
