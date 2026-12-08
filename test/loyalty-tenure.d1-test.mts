// 継続特典: 日数の数え方・リセット・休止・毎日のコインの上乗せ・2 か月目のアイコン枠
import assert from "node:assert/strict"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const L = await import(`${API}/lib/loyalty-tenure.ts`)
const { grantDailyCoinsBatch } = await import(`${API}/lib/daily-coins.ts`)

import { createTestD1 } from "./d1.mts"
const d1 = await createTestD1()
const db = d1.db

const DAY = 86400
const t0 = 1796742000 // 2026-12-09 00:00 JST
let nextId = 1
const sub = async (userId: string, type: string, status: string, endAt: number, subId = `sub_${userId}`) => {
  const id = nextId++
  await db.execute(
    `INSERT INTO subscriptions(id, nanoid, user_id, type, status, is_disabled, created_at, current_period_start, current_period_end, stripe_subscription_id)
     VALUES ($1, $2, $3, $4, $5, FALSE, $6, $6, $7, $8)`,
    [id, `n${id}`, userId, type, status, t0 - 10 * DAY, endAt, subId],
  )
}
const day = (n: number) => ({ now: t0 + n * DAY, today: `d${n}` })
const coreCalls: unknown[][] = []
const core = {
  prepare: (sql: string) => ({ bind: (...v: unknown[]) => ({ sql, v, run: async () => null }) }),
  batch: async (s: unknown[]) => {
    coreCalls.push(s)
  },
}
const notified: unknown[] = []
const notify = async (input: unknown) => {
  notified.push(input)
  return true
}
const row = async (u: string) => db.queryOne("SELECT * FROM subscription_loyalty WHERE user_id = $1", [u])

// 純粋な計算
assert.equal(L.toLoyaltyMonths(0), 0)
assert.equal(L.toLoyaltyMonths(1), 1)
assert.equal(L.toLoyaltyMonths(30), 1)
assert.equal(L.toLoyaltyMonths(31), 2)
assert.equal(L.toLoyaltyMonths(331), 12)
assert.equal(L.withLoyaltyCoinBonus(1000, 1), 1000)
assert.equal(L.withLoyaltyCoinBonus(1000, 2), 1050)
assert.equal(L.withLoyaltyCoinBonus(500, 6), 550)
assert.equal(L.withLoyaltyCoinBonus(2000, 36), 2200)
assert.equal(L.loyaltyProtectBonus(18), 100)
assert.equal(L.loyaltyProtectBonus(36), 150)
assert.equal(L.loyaltyProtectBonus(2), 0)
assert.equal(L.loyaltyProtectBonus(3), 50)
assert.deepEqual(L.toLoyaltyStatus({ active_days: 1 }).next, { months: 2, perk: "frame", daysLeft: 30 })
const mail = (await import(`${API}/lib/retention.ts`)).buildLoyaltyMilestoneEmail({ milestones: [2], locale: "ja", optout: null })
assert.match(mail.subject, /継続2か月目/)
assert.match(mail.html, /継続の月桂樹/)

await sub("101", "STANDARD", "paid", t0 + 400 * DAY)
await sub("trial", "LITE", "trialing", t0 + 400 * DAY)
await sub("demo", "LITE", "paid", t0 + 400 * DAY, "manual_demo_x")
await sub("leaver", "LITE", "cancellation_requested", t0 + 2 * DAY)
await sub("pauser", "LITE", "paid", t0 + 2 * DAY)

// 1 日目: 有料の人だけ数える（お試し・動作確認用は数えない）。同じ日に 2 回回しても 1 日
await L.runLoyaltyJob({ db, core, ...day(0) })
await L.runLoyaltyJob({ db, core, ...day(0) })
assert.equal((await row("101"))?.active_days, 1)
assert.equal(await row("trial"), null)
assert.equal(await row("demo"), null)

// pauser は 1 か月休止に入る
await db.execute(
  `INSERT INTO subscription_pauses(user_id, stripe_subscription_id, pass_type, paused_from, resumes_at, reason, created_at)
   VALUES ('pauser', 'sub_pauser', 'LITE', $1, $2, 'not_using', $1)`,
  [t0 + 2 * DAY, t0 + 16 * DAY],
)
for (let n = 1; n <= 30; n++) await L.runLoyaltyJob({ db, core, notify, ...day(n) })
// 31 日目 = 2 か月目。ヘッダー枠を 1 回だけ付けてお知らせ
assert.equal((await row("101"))?.active_days, 31)
assert.equal((await row("101"))?.notified_months, 2)
const frameCalls = () => coreCalls.filter((c) => String((c[0] as { sql: string }).sql).includes("gacha_user_items"))
assert.equal(frameCalls().length, 1)
assert.equal((frameCalls()[0][0] as { v: unknown[] }).v[1], "header:loyalty-laurel")
// 継続の実績: 30 日を超えたので plan-tenure-30 を記録する文が送られている
assert.ok(coreCalls.some((c) => String((c[1] as { sql?: string })?.sql ?? "").includes("user_achievement_unlocks")))
assert.deepEqual(notified, [{ userId: "101", milestones: [2] }])
await L.runLoyaltyJob({ db, core, notify, ...day(31) })
assert.equal(frameCalls().length, 1)
assert.equal(notified.length, 1)
// 累計: 解約した人も 0 には戻らない（プランが無い日は数えないだけ）
assert.equal((await row("leaver"))?.active_days, 2)
assert.ok(Number((await row("pauser"))?.active_days) > 0)

// 毎日のコイン: 2 か月目は +10%、まだ 1 か月目の人は上乗せなし
const granted = await grantDailyCoinsBatch({
  db,
  entries: [
    { userId: "101", planType: "STANDARD" },
    { userId: "leaver", planType: "LITE" },
  ],
  now: t0 + 32 * DAY,
  source: "test",
  recordPendingEvents: false,
})
const byUser = Object.fromEntries(granted.map((g: { user_id: string; free_delta: number }) => [g.user_id, g.free_delta]))
assert.equal(byUser["101"], 1050)
assert.equal(byUser.leaver, 500)
console.log("loyalty-tenure ok")
// 過去の契約: 3 日以内の切れ目はつながる、お試しは数えない、今続いているのは最後のつながりだけ
const now2 = t0
const hist = L.computeTenureFromHistory(
  [
    { user_id: "a", created_at: now2 - 400 * DAY, current_period_end: now2 - 300 * DAY, trial_end: null, status: "canceled", stripe_subscription_id: "sub_1" },
    { user_id: "a", created_at: now2 - 299 * DAY, current_period_end: now2 - 100 * DAY, trial_end: null, status: "canceled", stripe_subscription_id: "sub_2" },
    { user_id: "a", created_at: now2 - 50 * DAY, current_period_end: now2 + 10 * DAY, trial_end: now2 - 43 * DAY, status: "paid", stripe_subscription_id: "sub_3" },
    { user_id: "b", created_at: now2 - 90 * DAY, current_period_end: now2 - 20 * DAY, trial_end: null, status: "canceled", stripe_subscription_id: "sub_4" },
  ],
  now2,
)
assert.deepEqual(hist.get("a"), { bestDays: 300, currentDays: 43, totalDays: 343 })
assert.deepEqual(hist.get("b"), { bestDays: 70, currentDays: 0, totalDays: 70 })

// 運営の一括: 今の契約者は今続いている日数（短くはしない）、全員の一番長い日数
await db.execute("DELETE FROM subscription_loyalty")
await db.execute("DELETE FROM subscriptions")
await sub("201", "STANDARD", "paid", t0 + 20 * DAY)
await db.execute("UPDATE subscriptions SET created_at = $1 WHERE user_id = '201'", [t0 - 100 * DAY])
await sub("202", "LITE", "canceled", t0 - 30 * DAY)
await db.execute("UPDATE subscriptions SET created_at = $1, is_disabled = TRUE WHERE user_id = '202'", [t0 - 400 * DAY])
coreCalls.length = 0
const dry = await L.backfillTenure({ db, core, now: t0, today: "d0", dryRun: true })
assert.equal(dry.users, 2)
assert.equal(dry.paying, 1)
const done = await L.backfillTenure({ db, core, now: t0, today: "d0" })
assert.equal(done.synced, 2)
assert.equal((await row("201"))?.active_days, 100)
assert.equal((await row("201"))?.best_days, 100)
assert.equal((await row("202"))?.active_days, 370)
assert.equal((await row("202"))?.best_days, 370)
assert.equal(L.toLoyaltyStatus(await row("202")).nextBadge.days, 730)
await d1.dispose()
process.exit(0)
