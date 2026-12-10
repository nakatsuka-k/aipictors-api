// 決済を途中でやめた人への「お手続きの続き」（lib/checkout-recovery.ts。Stripe はモック）
import assert from "node:assert/strict"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const { app } = await import(`${API}/app.ts`)
const { signPayload } = await import(`${API}/lib/stripe.ts`)

import { createTestD1 } from "./d1.mts"
const d1 = await createTestD1()
const db = d1.db
const env: Record<string, unknown> = {
  DB: d1.DB,
  GENLOG: d1.GENLOG,
  INTERNAL_API_TOKEN: "internal",
  STRIPE_SECRET_KEY: "sk_test_dummy",
  STRIPE_WEBHOOK_SECRET_PREMIUM_COINS: "whsec_test",
  FIRST_MONTH_COUPON_ID: "HALF",
  LITE_TRIAL_DAYS: "7",
}

type Call = { method: string; url: string; body: URLSearchParams }
const calls: Call[] = []
let nextSession = 1
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input)
  assert.ok(url.startsWith("https://api.stripe.com/v1/"), `予期しない fetch: ${url}`)
  const method = init?.method ?? "GET"
  const body = new URLSearchParams(typeof init?.body === "string" ? init.body : init?.body ? String(init.body) : "")
  calls.push({ method, url, body })
  if (url.endsWith("/v1/account")) return Response.json({ capabilities: { paypay_payments: "pending" } })
  if (url.includes("/checkout/sessions")) {
    const id = `cs_test_${nextSession++}`
    return Response.json({ id, url: `https://checkout.stripe.test/${id}` })
  }
  return Response.json({})
}) as typeof fetch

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

const webhook = async (type: string, object: Record<string, unknown>) => {
  const payload = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type, data: { object } })
  const timestamp = Math.floor(Date.now() / 1000)
  const signature = await signPayload("whsec_test", `${timestamp}.${payload}`)
  const res = await app.fetch(
    new Request("http://api.test/webhooks/stripe/premium-coins", {
      method: "POST",
      headers: { "stripe-signature": `t=${timestamp},v1=${signature}` },
      body: payload,
    }),
    env,
    { waitUntil: () => {}, passThroughOnException: () => {} },
  )
  assert.equal(res.status, 200)
}

const now = Math.floor(Date.now() / 1000)
// 判定は作ってから 15 分たった決済だけなので、作った時刻を過去にずらす
const age = async (sessionId: string, seconds: number) => {
  await db.execute("UPDATE checkout_sessions SET created_at = $1 WHERE session_id = $2", [now - seconds, sessionId])
}
const lastSessionId = () => `cs_test_${nextSession - 1}`
const recovery = async (userId: string) => (await call("GET", `/stripe/checkout/recovery/${userId}`)).body.data
const startSubscription = async (userId: string, body: Record<string, unknown> = {}) => {
  const res = await call("POST", "/stripe/checkout/subscription", { userId, passType: "STANDARD", origin: "https://www.aipictors.com", ...body })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  return lastSessionId()
}

let failed = 0
const test = async (name: string, run: () => Promise<void>) => {
  calls.length = 0
  try {
    await run()
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}

await test("決済画面を作ると記録し、15 分たって完了していなければ同じ選択（プラン・払い方）で出す", async () => {
  const sessionId = await startSubscription("7001", { interval: "year", locale: "en" })
  const row = await db.queryOne<Record<string, unknown>>("SELECT * FROM checkout_sessions WHERE session_id = $1", [sessionId])
  assert.equal(row?.user_id, "7001")
  assert.equal(row?.kind, "subscription")
  assert.equal(row?.pass_type, "STANDARD")
  assert.equal(row?.interval, "year")
  assert.equal(row?.locale, "en")
  assert.equal(row?.status, "open")
  assert.equal(await recovery("7001"), null, "作ってすぐは出さない")
  await age(sessionId, 20 * 60)
  const data = await recovery("7001")
  assert.equal(data.sessionId, sessionId)
  assert.equal(data.kind, "subscription")
  assert.equal(data.passType, "STANDARD")
  assert.equal(data.interval, "year")
  assert.equal(data.firstMonthHalfPrice, false, "年払いには初月半額は付かない")
  assert.deepEqual(data.prepaidPass, { passType: "STANDARD", interval: "year", amountYen: data.amountYen })
})

await test("期限切れ（checkout.session.expired）でも出す。完了（completed）したら出さない", async () => {
  const sessionId = await startSubscription("7002")
  await age(sessionId, 3600)
  await webhook("checkout.session.expired", { id: sessionId, metadata: { kind: "subscription" } })
  const data = await recovery("7002")
  assert.equal(data.expired, true)
  assert.equal(data.firstMonthHalfPrice, true)
  await webhook("checkout.session.completed", { id: sessionId, payment_status: "paid", metadata: { kind: "subscription" } })
  assert.equal(await recovery("7002"), null)
  // 完了のあとに期限切れが届いても戻さない
  await webhook("checkout.session.expired", { id: sessionId })
  const row = await db.queryOne<Record<string, unknown>>("SELECT status FROM checkout_sessions WHERE session_id = $1", [sessionId])
  assert.equal(row?.status, "complete")
})

await test("閉じた決済は二度と出さない。新しい決済をやめたらまた出す", async () => {
  const first = await startSubscription("7003")
  await age(first, 3600)
  assert.equal((await call("POST", "/stripe/checkout/recovery", { userId: "7003", sessionId: first, action: "shown" })).status, 200)
  assert.equal((await recovery("7003")).sessionId, first, "出しただけ（閉じていない）なら 24 時間は出す")
  await call("POST", "/stripe/checkout/recovery", { userId: "7003", sessionId: first, action: "dismissed" })
  assert.equal(await recovery("7003"), null)
  const second = await startSubscription("7003", { passType: "LITE" })
  await age(second, 1800)
  assert.equal((await recovery("7003")).sessionId, second)
})

await test("出したまま 24 時間たったら出さない", async () => {
  const sessionId = await startSubscription("7004")
  await age(sessionId, 2 * 86400)
  await db.execute("UPDATE checkout_sessions SET prompt_shown_at = $1 WHERE session_id = $2", [now - 25 * 3600, sessionId])
  assert.equal(await recovery("7004"), null)
})

await test("7 日より前の決済・ほかの人の決済は出さない。ほかの人からは閉じられない", async () => {
  const sessionId = await startSubscription("7005")
  await age(sessionId, 8 * 86400)
  assert.equal(await recovery("7005"), null)
  await age(sessionId, 3600)
  await call("POST", "/stripe/checkout/recovery", { userId: "9999", sessionId, action: "dismissed" })
  assert.equal((await recovery("7005")).sessionId, sessionId)
  assert.equal(await recovery("9999"), null)
})

await test("プランに入っている人（パスを含む）・ライト1日体験中の人には出さない", async () => {
  const sessionId = await startSubscription("7006")
  await age(sessionId, 3600)
  await db.execute(
    `INSERT INTO subscriptions(nanoid, user_id, type, status, is_disabled, created_at, current_period_start, current_period_end, stripe_subscription_id)
      VALUES ('n-7006', '7006', 'LITE', 'paid', FALSE, $1, $1, $2, 'prepaid:cs_x')`,
    [now, now + 30 * 86400],
  )
  assert.equal(await recovery("7006"), null)

  const other = await startSubscription("7007")
  await age(other, 3600)
  const jst = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(new Date())
  await db.execute("INSERT INTO lite_day_trials (user_id, trial_date, started_at) VALUES ('7007', $1, $2)", [jst, now - 60])
  assert.equal(await recovery("7007"), null)
})

await test("押したら記録し、7 日間はほかの決済でも出さない。押したあとの完了を「戻ってきた」として記録する", async () => {
  const first = await startSubscription("7008")
  await age(first, 3600)
  await call("POST", "/stripe/checkout/recovery", { userId: "7008", sessionId: first, action: "resumed", choice: "prepaid" })
  const second = (await call("POST", "/stripe/checkout/prepaid-pass", { userId: "7008", passType: "STANDARD", interval: "month", origin: "https://www.aipictors.com" }))
  assert.equal(second.status, 200, JSON.stringify(second.body))
  const secondId = lastSessionId()
  const secondRow = await db.queryOne<Record<string, unknown>>("SELECT kind FROM checkout_sessions WHERE session_id = $1", [secondId])
  assert.equal(secondRow?.kind, "prepaid_pass")
  await age(secondId, 1800)
  assert.equal(await recovery("7008"), null)
  await webhook("checkout.session.completed", { id: secondId, payment_status: "paid", metadata: {} })
  const row = await db.queryOne<Record<string, unknown>>("SELECT prompt_choice, recovered_session_id FROM checkout_sessions WHERE session_id = $1", [first])
  assert.equal(row?.prompt_choice, "prepaid")
  assert.equal(row?.recovered_session_id, secondId)
})

await test("お試しの決済は trial で出し、お試しが使えなくなったらライトの月払いで出す", async () => {
  const sessionId = await startSubscription("7009", { passType: "LITE", interval: "month", trial: true })
  await age(sessionId, 3600)
  const data = await recovery("7009")
  assert.equal(data.kind, "trial")
  assert.equal(data.passType, "LITE")
  assert.deepEqual(data.prepaidPass, { passType: "LITE", interval: "month", amountYen: data.amountYen })
  env.LITE_TRIAL_DAYS = ""
  const fallback = await recovery("7009")
  assert.equal(fallback.kind, "subscription")
  assert.equal(fallback.firstMonthHalfPrice, true)
  env.LITE_TRIAL_DAYS = "7"
})

await test("CHECKOUT_RECOVERY=0 で止まる（記録は続ける）", async () => {
  env.CHECKOUT_RECOVERY = "0"
  const sessionId = await startSubscription("7010")
  await age(sessionId, 3600)
  assert.equal(await recovery("7010"), null)
  assert.ok(await db.queryOne("SELECT session_id FROM checkout_sessions WHERE session_id = $1", [sessionId]))
  delete env.CHECKOUT_RECOVERY
  assert.equal((await recovery("7010")).sessionId, sessionId)
})

await test("決済画面の支払いボタンの下の一文: 英語は現地通貨か円、パスは自動更新なし", async () => {
  await startSubscription("7011", { locale: "en" })
  const en = calls.find((c) => c.url.includes("/checkout/sessions"))!.body.get("custom_text[submit][message]") ?? ""
  assert.match(en, /local currency/)
  assert.match(en, /Japanese yen/)
  assert.match(en, /cancel anytime/)
  calls.length = 0
  await call("POST", "/stripe/checkout/prepaid-pass", { userId: "7012", passType: "LITE", interval: "month", origin: "https://www.aipictors.com" })
  const ja = calls.find((c) => c.url.includes("/checkout/sessions"))!.body.get("custom_text[submit][message]") ?? ""
  assert.match(ja, /自動更新はありません/)
})

await test("記録に失敗しても決済画面は返す", async () => {
  await db.execute("ALTER TABLE checkout_sessions RENAME TO checkout_sessions_off")
  try {
    const res = await call("POST", "/stripe/checkout/subscription", { userId: "7013", passType: "LITE", origin: "https://www.aipictors.com" })
    assert.equal(res.status, 200)
    assert.ok(res.body.data.url)
  } finally {
    await db.execute("ALTER TABLE checkout_sessions_off RENAME TO checkout_sessions")
  }
})

await d1.dispose()
if (failed > 0) process.exit(1)
