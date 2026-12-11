// Stripe webhook の二重配信: 先に行を取って処理し、失敗したら取った行を消す（再送で処理し直せる）
import assert from "node:assert/strict"
import { createTestD1 } from "./d1.mts"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const { webhookRoutes } = await import(`${API}/routes/webhooks.ts`)
const d1 = await createTestD1()
const env = { DB: d1.DB, GENLOG: d1.GENLOG, STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_WEBHOOK_SECRET_CONNECT: "whsec_connect_test" }

const sign = async (secret: string, payload: string) => {
  const t = Math.floor(Date.now() / 1000)
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`))
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")
  return `t=${t},v1=${hex}`
}
const post = async (path: string, secret: string, event: unknown) => {
  const payload = JSON.stringify(event)
  const res = await webhookRoutes.request(path, { method: "POST", body: payload, headers: { "stripe-signature": await sign(secret, payload) } }, env)
  return res
}
const rows = async (key: string) => (await d1.db.query("SELECT event_id FROM webhook_events WHERE event_id = $1", [key])).length

// 1) 同じイベントが 2 回届いても 2 回目は 200（deduplicated）で、行は 1 つ
const ok = { id: "evt_ok", type: "payout.failed", account: "acct_x", data: { object: { failure_code: "x" } } }
let res = await post("/stripe/connect", env.STRIPE_WEBHOOK_SECRET_CONNECT, ok)
assert.equal(res.status, 200)
assert.equal(await rows("connect:evt_ok"), 1)
res = await post("/stripe/connect", env.STRIPE_WEBHOOK_SECRET_CONNECT, ok)
assert.equal(res.status, 200)
assert.equal((await res.json()).data.deduplicated, true)
assert.equal(await rows("connect:evt_ok"), 1)

// 2) 処理が失敗したら行を消して 500。Stripe の再送で処理し直せる
const bad = { id: "evt_bad", type: "account.updated", data: { object: null } }
const silenced = console.error
console.error = () => {}
try {
  res = await post("/stripe/connect", env.STRIPE_WEBHOOK_SECRET_CONNECT, bad).catch((e) => ({ status: 500, error: e }))
} finally {
  console.error = silenced
}
assert.equal(res.status, 500)
assert.equal(await rows("connect:evt_bad"), 0)

// 3) /stripe も同じ
const s = { id: "evt_s", type: "customer.subscription.trial_will_end", data: { object: { id: "sub_1" } } }
assert.equal((await post("/stripe", env.STRIPE_WEBHOOK_SECRET, s)).status, 200)
const again = await post("/stripe", env.STRIPE_WEBHOOK_SECRET, s)
assert.equal(again.status, 200)
assert.equal((await again.json()).data.deduplicated, true)

await d1.dispose()
console.log("webhook idempotency ok")
