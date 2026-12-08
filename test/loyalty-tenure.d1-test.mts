// 継続特典: プラン別の累計日数・いちばん良い特典・毎日のコイン・ヘッダー枠とお知らせ・過去の契約からの入れ直し
import assert from "node:assert/strict"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const L = await import(`${API}/lib/loyalty-tenure.ts`)
const { grantDailyCoinsBatch } = await import(`${API}/lib/daily-coins.ts`)
const { buildLoyaltyMilestoneEmail } = await import(`${API}/lib/retention.ts`)

import { createTestD1 } from "./d1.mts"
const d1 = await createTestD1()
const db = d1.db

const DAY = 86400
const t0 = 1796742000 // 2026-12-09 00:00 JST
let nextId = 1
const sub = async (userId: string, type: string, status: string, endAt: number, subId = `sub_${userId}_${nextId}`, createdAt = t0 - 10 * DAY) => {
  const id = nextId++
  await db.execute(
    `INSERT INTO subscriptions(id, nanoid, user_id, type, status, is_disabled, created_at, current_period_start, current_period_end, stripe_subscription_id)
     VALUES ($1, $2, $3, $4, $5, FALSE, $6, $6, $7, $8)`,
    [id, `n${id}`, userId, type, status, createdAt, endAt, subId],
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
const notified: Array<{ userId: string; reached: Array<{ plan: string; months: number }> }> = []
const notify = async (input: { userId: string; reached: Array<{ plan: string; months: number }> }) => {
  notified.push(input)
  return true
}
const row = async (u: string) => db.queryOne("SELECT * FROM subscription_loyalty WHERE user_id = $1", [u])

// 段といちばん良い特典
assert.equal(L.toLoyaltyMonths(30), 1)
assert.equal(L.toLoyaltyMonths(31), 2)
assert.deepEqual(L.toLoyaltyPerks({ LITE: 200, STANDARD: 0, PREMIUM: 0 }), { coinBonusRate: 0.05, protectBonus: 30 })
assert.deepEqual(L.toLoyaltyPerks({ LITE: 200, STANDARD: 200, PREMIUM: 0 }), { coinBonusRate: 0.1, protectBonus: 50 })
// ライト 3 年でも、プレミアム 3 か月の方が保護は多い（上の特典が優先）
assert.deepEqual(L.toLoyaltyPerks({ LITE: 1100, STANDARD: 70, PREMIUM: 70 }), { coinBonusRate: 0.1, protectBonus: 100 })
assert.equal(L.withLoyaltyCoinBonus(1000, 0.05), 1050)

await sub("101", "STANDARD", "paid", t0 + 400 * DAY)
await sub("102", "PREMIUM", "paid", t0 + 400 * DAY)
await sub("103", "LITE", "trialing", t0 + 400 * DAY)

for (let n = 0; n <= 30; n++) await L.runLoyaltyJob({ db, core, notify, ...day(n) })
await L.runLoyaltyJob({ db, core, notify, ...day(30) }) // 同じ日に 2 回でも 1 日
const r101 = await row("101")
assert.equal(r101?.active_days, 31)
assert.equal(r101?.standard_days, 31)
assert.equal(r101?.premium_days, 0)
assert.equal((await row("102"))?.premium_days, 31)
assert.equal(await row("103"), null)
// 2 か月目: ヘッダー枠（どのプランでも 1 回）、お知らせはスタンダードの段も一緒に
const frameCalls = coreCalls.filter((c) => String((c[0] as { sql: string }).sql).includes("gacha_user_items"))
assert.equal(frameCalls.length, 2)
const n101 = notified.find((x) => x.userId === "101")
assert.deepEqual(n101?.reached, [{ plan: "LITE", months: 2 }, { plan: "STANDARD", months: 2 }])
await L.runLoyaltyJob({ db, core, notify, ...day(31) })
assert.equal(notified.length, 2)

// 毎日のコイン: スタンダード 2 か月目は +5%
const granted = await grantDailyCoinsBatch({
  db,
  entries: [{ userId: "101", planType: "STANDARD" }],
  now: t0 + 32 * DAY,
  source: "test",
  recordPendingEvents: false,
})
assert.equal(granted[0].free_delta, 1050)

// お知らせの文面
const mail = buildLoyaltyMilestoneEmail({ reached: [{ plan: "LITE", months: 2 }, { plan: "STANDARD", months: 2 }], days: { LITE: 31, STANDARD: 31, PREMIUM: 0 }, locale: "ja", optout: null })
assert.match(mail.html, /継続の月桂樹/)
assert.match(mail.html, /スタンダード 2か月目/)
assert.match(mail.html, /\+5%/)

// 状態: 今のプランの段で次の特典
const st = L.toLoyaltyStatus(await row("101"), "STANDARD")
assert.equal(st.next.months, 3)
assert.equal(st.coinBonusRate, 0.05)

// 過去の契約: プランは契約ごと、上のプランの日は下にも数える。3 日以内の切れ目はつながる
const hist = L.computeTenureFromHistory(
  [
    { user_id: "a", type: "LITE", created_at: t0 - 400 * DAY, current_period_end: t0 - 300 * DAY, trial_end: null, status: "canceled", stripe_subscription_id: "sub_1" },
    { user_id: "a", type: "PREMIUM", created_at: t0 - 299 * DAY, current_period_end: t0 - 200 * DAY, trial_end: null, status: "canceled", stripe_subscription_id: "sub_2" },
    { user_id: "a", type: "STANDARD", created_at: t0 - 50 * DAY, current_period_end: t0 + 10 * DAY, trial_end: t0 - 43 * DAY, status: "paid", stripe_subscription_id: "sub_3" },
  ],
  t0,
)
assert.deepEqual(hist.get("a"), { LITE: 243, STANDARD: 142, PREMIUM: 99 })

// 運営の一括
await db.execute("DELETE FROM subscription_loyalty")
await db.execute("DELETE FROM subscriptions")
await sub("201", "PREMIUM", "paid", t0 + 20 * DAY, "sub_201", t0 - 100 * DAY)
await sub("202", "LITE", "canceled", t0 - 30 * DAY, "sub_202", t0 - 400 * DAY)
coreCalls.length = 0
const dry = await L.backfillTenure({ db, core, now: t0, today: "d0", dryRun: true })
assert.equal(dry.users, 2)
assert.equal(dry.paying, 1)
const done = await L.backfillTenure({ db, core, now: t0, today: "d0" })
assert.equal(done.synced, 2)
assert.equal((await row("201"))?.premium_days, 100)
assert.equal((await row("201"))?.standard_days, 100)
assert.equal((await row("202"))?.active_days, 370)
assert.equal((await row("202"))?.standard_days, 0)
console.log("loyalty-tenure ok")
await d1.dispose()
process.exit(0)
