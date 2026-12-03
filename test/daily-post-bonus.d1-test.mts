// 毎日の投稿ボーナス: 付与・1 日 1 回・7 日連続・削除や非公開で付かない・フリーコインだけ・重複画像・同じ IP・止めるスイッチ
import assert from "node:assert/strict"
import { Miniflare } from "miniflare"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const { app } = await import(`${API}/app.ts`)
const { runDailyPostBonusJob, getDailyPostBonusStatus, toWorkTime, DAILY_POST_BONUS } = await import(`${API}/lib/daily-post-bonus.ts`)

import { createTestD1 } from "./d1.mts"
const d1 = await createTestD1()
const db = d1.db

const coreMf = new Miniflare({ modules: true, script: "export default { fetch() { return new Response('ok') } }", d1Databases: ["CORE"] })
const CORE = await coreMf.getD1Database("CORE")
await CORE.prepare(
  `CREATE TABLE works (id INTEGER PRIMARY KEY AUTOINCREMENT, userId INTEGER NOT NULL, time TEXT NOT NULL, image_hash_sha256 TEXT NOT NULL DEFAULT '',
    is_deleted INTEGER NOT NULL DEFAULT 0, adminViewMode INTEGER NOT NULL DEFAULT 0, viewMode INTEGER NOT NULL DEFAULT 0)`,
).run()
await CORE.prepare("CREATE TABLE ip_bindings (ip TEXT NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY (ip, user_id))").run()

const env: any = { DB: d1.DB, GENLOG: d1.GENLOG, SYSTEM_CORE: CORE, INTERNAL_API_TOKEN: "internal", DAILY_POST_BONUS_ENABLED: "1" }
const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.fetch(
    new Request(`http://api.test${path}`, {
      method,
      headers: { authorization: "Bearer internal", "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    }),
    env,
    { waitUntil: () => {}, passThroughOnException: () => {} },
  )
  return { status: res.status, body: (await res.json()) as { error: string | null; data: any } }
}

const base = Math.floor(Date.now() / 1000)
let nextUser = 9000
const newUser = () => String(nextUser++)
let hashCounter = 0
// at: 投稿の UNIX 秒
const post = async (userId: string, at: number, extra: Partial<{ hash: string; deleted: number; admin: number; view: number }> = {}) => {
  const result = await CORE.prepare(
    "INSERT INTO works(userId, time, image_hash_sha256, is_deleted, adminViewMode, viewMode) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(Number(userId), toWorkTime(at), extra.hash ?? `h${hashCounter++}`, extra.deleted ?? 0, extra.admin ?? 0, extra.view ?? 0)
    .run()
  return Number(result.meta.last_row_id)
}
const balances = async (userId: string) =>
  (await db.queryOne<any>("SELECT free_balance, premium_balance FROM coin_balances WHERE user_id = $1", [userId])) ?? { free_balance: 0, premium_balance: 0 }
const free = async (userId: string) => Number((await balances(userId)).free_balance)
const run = (now: number) => runDailyPostBonusJob({ db, core: CORE, env, now })
const hours = (n: number) => n * 3600
const bonusRows = (userId: string) => db.query<any>("SELECT * FROM daily_post_bonus_days WHERE user_id = $1 ORDER BY day", [userId])

let failed = 0
const test = async (name: string, fn: () => Promise<void>) => {
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}`)
    console.log(error)
  }
}

// 導入前の投稿には付けない: 最初の回は印を付けるだけ
const oldUser = newUser()
await post(oldUser, base - hours(5))
await test("初回は印を付けるだけで、導入前の投稿にはさかのぼって付けない", async () => {
  assert.deepEqual(await run(base), { checked: 0, granted: 0, skipped: 0 })
  assert.equal(await free(oldUser), 0)
})

let clock = base
// 前回の定期処理が見たあとの時刻（= 投稿から 1 時間たった直後に確かめる回）に投稿を置く。k が大きいほど少しあと
const tick = (seconds = hours(2)) => {
  clock += seconds
}
const slot = (k = 0) => clock - hours(1) - 600 + k * 10

await test("投稿から 1 時間たつまでは付かず、たつと 50 フリーコイン（プレミアムではない）。通知と台帳も残る", async () => {
  const user = newUser()
  tick(hours(1))
  await post(user, clock - 600)
  tick(600) // 投稿の 10 分後
  assert.equal((await run(clock)).granted, 0)
  assert.equal(await free(user), 0)
  assert.equal((await getDailyPostBonusStatus({ db, core: CORE, env, userId: user, now: clock })).state, "pending")
  tick(hours(1))
  assert.equal((await run(clock)).granted, 1)
  assert.equal(await free(user), 50)
  assert.equal(Number((await balances(user)).premium_balance), 0)
  const lot = await db.queryOne<any>("SELECT coin_type, remaining, expires_at FROM coin_lots WHERE user_id = $1", [user])
  assert.equal(lot.coin_type, "FREE")
  assert.ok(Number(lot.expires_at) > clock)
  const ledger = await db.queryOne<any>("SELECT coin_type, delta, reason FROM coin_ledger WHERE user_id = $1", [user])
  assert.deepEqual({ ...ledger }, { coin_type: "FREE", delta: 50, reason: "投稿ボーナス" })
  const event = await db.queryOne<any>("SELECT message, free_coins FROM coin_pending_events WHERE user_id = $1", [user])
  assert.equal(Number(event.free_coins), 50)
  assert.match(event.message, /投稿ボーナス/)
})

await test("1 日 1 回まで: 同じ日に何件投稿しても 50 だけ", async () => {
  const user = newUser()
  tick()
  await post(user, slot(0))
  await post(user, slot(1))
  await post(user, slot(2))
  const result = await run(clock)
  assert.equal(result.granted, 1)
  assert.equal(await free(user), 50)
  assert.equal((await bonusRows(user)).length, 1)
  tick(60)
  await run(clock)
  assert.equal(await free(user), 50)
})

await test("削除・運営の非表示・限定公開の投稿には付かない。その日あとから出した公開の投稿に付く", async () => {
  const user = newUser()
  tick()
  await post(user, slot(0), { deleted: 1 })
  await post(user, slot(1), { admin: 1 })
  await post(user, slot(2), { view: 2 })
  assert.equal((await run(clock)).granted, 0)
  assert.equal(await free(user), 0)
  tick()
  await post(user, slot(0))
  assert.equal((await run(clock)).granted, 1)
  assert.equal(await free(user), 50)
})

await test("1 時間のあいだに削除された投稿には付かない（定期処理が見る時点で消えている）", async () => {
  const user = newUser()
  tick()
  const id = await post(user, slot(0))
  await CORE.prepare("UPDATE works SET is_deleted = 1 WHERE id = ?").bind(id).run()
  assert.equal((await run(clock)).granted, 0)
  assert.equal(await free(user), 0)
})

await test("7 日連続で +150。途切れたら 0 から数え直す。状態の API に連続日数が出る", async () => {
  const user = newUser()
  for (let i = 1; i <= 6; i += 1) {
    tick(86400)
    await post(user, slot())
    await run(clock)
  }
  let rows = await bonusRows(user)
  assert.deepEqual(rows.map((r) => Number(r.streak)), [1, 2, 3, 4, 5, 6])
  assert.equal(await free(user), 300)
  tick(86400)
  await post(user, slot())
  await run(clock)
  rows = await bonusRows(user)
  assert.equal(Number(rows[6].streak), 7)
  assert.equal(Number(rows[6].streak_bonus_coins), 150)
  assert.equal(await free(user), 300 + 50 + 150)
  const reasons = (await db.query<any>("SELECT reason FROM coin_ledger WHERE user_id = $1 AND delta = 150", [user])).map((r) => r.reason)
  assert.deepEqual(reasons, ["投稿ボーナス（7日連続）"])
  assert.equal(Number((await balances(user)).premium_balance), 0)
  // 1 日あけて投稿 → 1 日目から
  tick(2 * 86400)
  await post(user, slot())
  await run(clock)
  rows = await bonusRows(user)
  assert.equal(Number(rows[7].streak), 1)
  assert.equal(Number(rows[7].streak_bonus_coins), 0)
  const status = await getDailyPostBonusStatus({ db, core: CORE, env, userId: user, now: clock })
  assert.equal(status.state, "achieved")
  assert.equal(status.streak, 1)
  assert.equal(status.daysToStreakBonus, 6)
  assert.equal(status.coins, DAILY_POST_BONUS.coins)
  assert.equal(status.enabled, true)
  // 今日の分がまだの翌日は、昨日までの連続日数を出す（今日中に付けば続く）
  tick(86400)
  const next = await getDailyPostBonusStatus({ db, core: CORE, env, userId: user, now: clock })
  assert.equal(next.state, "none")
  assert.equal(next.streak, 1)
})

await test("同じ人が前に出した画像と同じ画像の投稿には付かない", async () => {
  const user = newUser()
  tick(86400)
  await post(user, slot(0), { hash: "same-image" })
  await run(clock)
  assert.equal(await free(user), 50)
  tick(86400)
  await post(user, slot(0), { hash: "same-image" })
  const result = await run(clock)
  assert.equal(result.granted, 0)
  assert.equal(result.skipped, 1)
  assert.equal(await free(user), 50)
  const skip = await db.queryOne<any>("SELECT reason FROM daily_post_bonus_skips WHERE user_id = $1", [user])
  assert.equal(skip.reason, "duplicate_image")
})

await test("同じ IP のアカウントは 1 日 2 人まで。3 人目には付かない", async () => {
  const users = [newUser(), newUser(), newUser()]
  for (const u of users) await CORE.prepare("INSERT INTO ip_bindings(ip, user_id) VALUES ('203.0.113.9', ?)").bind(Number(u)).run()
  tick()
  for (const [i, u] of users.entries()) await post(u, slot(i))
  const result = await run(clock)
  assert.equal(result.granted, 2)
  assert.equal(result.skipped, 1)
  assert.deepEqual([await free(users[0]), await free(users[1]), await free(users[2])], [50, 50, 0])
})

await test("止めるスイッチ: DAILY_POST_BONUS_ENABLED が空・0 の間は付けず、再開してもその間の投稿には付かない", async () => {
  const user = newUser()
  tick()
  await post(user, slot(0))
  for (const value of ["", "0"]) {
    env.DAILY_POST_BONUS_ENABLED = value
    assert.deepEqual(await run(clock), { checked: 0, granted: 0, skipped: 0 })
    assert.equal((await call("POST", "/internal/daily-post-bonus/status", { userId: user })).body.data.enabled, false)
  }
  assert.equal(await free(user), 0)
  env.DAILY_POST_BONUS_ENABLED = "1"
  tick(60)
  assert.equal((await run(clock)).granted, 0)
  assert.equal(await free(user), 0)
  const next = newUser()
  tick()
  await post(next, slot(0))
  assert.equal((await run(clock)).granted, 1)
  assert.equal(await free(next), 50)
})

await test("定期処理が止まっていた間の投稿は、再開した回でまとめて付く", async () => {
  const user = newUser()
  tick()
  await post(user, slot(0))
  tick(hours(6)) // 6 時間 cron が動かなかった
  assert.equal((await run(clock)).granted, 1)
  assert.equal(await free(user), 50)
})

await test("予約投稿（まだ公開時刻になっていない）は「今日投稿した」に数えない", async () => {
  const user = newUser()
  tick()
  await post(user, clock + hours(1))
  const status = await getDailyPostBonusStatus({ db, core: CORE, env, userId: user, now: clock })
  assert.equal(status.state, "none")
})

await test("運営用 stats / estimate", async () => {
  const stats = (await call("GET", "/internal/daily-post-bonus/stats?days=90")).body.data
  assert.ok(Number(stats.totals.grants) > 0)
  assert.ok(Array.isArray(stats.skips))
  const estimate = (await call("GET", "/internal/daily-post-bonus/estimate?days=14")).body.data
  assert.equal(estimate.days, 14)
  assert.ok(estimate.users > 0)
})

await coreMf.dispose()
await d1.dispose()
process.exit(failed > 0 ? 1 : 0)
