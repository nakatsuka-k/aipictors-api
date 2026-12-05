// 解約予約中の人への「あと少しで終わります」のメール（Stripe と Resend はモック）
import assert from "node:assert/strict"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const { buildCancelReminderEmail, countGeneratedImages, sendCancelReminders } = await import(`${API}/lib/retention.ts`)
const { getStripeCustomerEmail } = await import(`${API}/lib/subscription-stripe.ts`)

import { createTestD1 } from "./d1.mts"
const d1 = await createTestD1()
const db = d1.db
const env = { DB: d1.DB, STRIPE_SECRET_KEY: "sk_test_dummy", RESEND_API_KEY: "re_dummy", INTERNAL_API_TOKEN: "internal" }

const now = Math.floor(Date.now() / 1000)
const DAY = 86400
let nextId = 1
const sub = async (userId: string, type: string, status: string, startDaysAgo: number, endInDays: number, subId: string) => {
  const id = nextId++
  await db.execute(
    `INSERT INTO subscriptions(id, nanoid, user_id, type, status, is_disabled, created_at, current_period_start, current_period_end, stripe_subscription_id)
     VALUES ($1, $2, $3, $4, $5, FALSE, $6, $6, $7, $8)`,
    [id, `n${id}`, userId, type, status, now - startDaysAgo * DAY, now + endInDays * DAY, subId]
  )
}
let ledgerId = 1
const consume = async (userId: string, daysAgo: number, reason = "image-generation:txt2img") => {
  await db.execute(
    `INSERT INTO coin_ledger(id, user_id, coin_type, delta, kind, reason, source, created_at) VALUES ($1, $2, 'FREE', -10, 'CONSUME', $3, 'x', $4)`,
    [ledgerId++, userId, reason, now - daysAgo * DAY]
  )
}

// スタンダードで解約予約中、あと 2 日。期間中に 3 枚（期間の前の 1 枚と推しコインは数えない）
await sub("std", "STANDARD", "cancellation_requested", 28, 2, "sub_std")
await consume("std", 1)
await consume("std", 5)
await consume("std", 20)
await consume("std", 40)
await consume("std", 2, "work-comment-support")
// ライトで解約予約中、あと 2 日。作っていない
await sub("lite", "LITE", "cancellation_requested", 28, 2, "sub_lite")
// 送らない: まだ 10 日ある / 解約予約していない
await sub("later", "STANDARD", "cancellation_requested", 20, 10, "sub_later")
await sub("paid", "STANDARD", "paid", 28, 2, "sub_paid")

assert.equal(await countGeneratedImages(db, "std", now - 28 * DAY), 3)
assert.equal(await countGeneratedImages(db, "std", 0), 0, "期間の始まりが分からないときは数えない")

const mails: { to: string[]; subject: string; html: string }[] = []
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input)
  if (url.startsWith("https://api.resend.com/emails")) {
    mails.push(JSON.parse(String(init?.body)))
    return Response.json({ id: `mail_${mails.length}` })
  }
  assert.ok(url.startsWith("https://api.stripe.com/v1/"), `予期しない fetch: ${url}`)
  const subId = /\/subscriptions\/([^?]+)/.exec(url)?.[1]
  if (subId) return Response.json({ id: subId, customer: `cus_${subId}`, status: "active", metadata: { locale: "ja" } })
  const customerId = /\/customers\/([^?]+)/.exec(url)?.[1]
  if (customerId) return Response.json({ email: `${customerId}@example.com` })
  return Response.json({})
}) as typeof fetch

const result = await sendCancelReminders(env, db, getStripeCustomerEmail)
assert.equal(result.sent, 2)
const std = mails.find((m) => m.to[0] === "cus_sub_std@example.com")!
assert.ok(std.html.includes("<b>3 枚</b>"), "期間中に作った枚数を出す")
assert.ok(std.html.includes("ライト（月額480円"), "スタンダードにはライトで続ける道を出す")
const lite = mails.find((m) => m.to[0] === "cus_sub_lite@example.com")!
assert.ok(!lite.html.includes("作った画像"), "0 枚のときは枚数を出さない")
assert.ok(!lite.html.includes("ライト（月額480円"), "ライトの人には出さない")

// 2 回目: 同じ契約には送らない
assert.equal((await sendCancelReminders(env, db, getStripeCustomerEmail)).sent, 0)

const en = buildCancelReminderEmail({ passType: "PREMIUM", periodEnd: now + 2 * DAY, locale: "en", generatedCount: 1234, optout: null })
assert.ok(en.html.includes("1,234 images") && en.html.includes("Lite (¥480/month"))
assert.ok(!en.html.includes("作った画像"))

console.log("cancel-reminder.d1-test ok")
process.exit(0)
