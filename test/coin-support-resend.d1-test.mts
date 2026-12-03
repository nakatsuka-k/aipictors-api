// 推しの送り直し: 残高不足で断られた source は、コインを足したあとの送り直しが通る。通った source の送り直しは二重に動かさず前回の結果を返す
import assert from "node:assert/strict"
import { createTestD1 } from "./d1.mts"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const coins = await import(`${API}/lib/coins.ts`)
const support = await import(`${API}/lib/coin-support/transfer.ts`)

const d1 = await createTestD1()
const db = d1.db
const balances = async (u: string) => {
  const s = await coins.getCoinSummary(db, u, {})
  return [s.freeBalance, s.premiumBalance]
}
const prepare = async (u: string, free: number, premium: number) => {
  await coins.ensureInitialCoinGrant({ db, userId: u, planType: "FREE" })
  const [f, p] = await balances(u)
  await coins.applyCoinDelta({ db, userId: u, freeDelta: free - f, premiumDelta: premium - p, kind: "GRANT", reason: "test" })
}
const send = (from: string, to: string, amount: number, source: string, now?: number) =>
  support.transferSupportCoins({ db, senderUserId: from, recipientUserId: to, coinType: "PREMIUM", amount, reason: "coin support", source, now })

await prepare("a", 0, 10)
await prepare("b", 0, 0)

// 残高不足で断られる（claim の行を残さない）
const denied = await send("a", "b", 50, "resend-1")
assert.equal(denied.ok, false)
assert.equal(denied.code, "INSUFFICIENT_COINS")
assert.equal((await db.queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM coin_support_request_claims WHERE source = 'resend-1'"))?.n, 0)

// コインを足して同じ source で送り直す → 通る
await prepare("a", 0, 100)
const ok = await send("a", "b", 50, "resend-1")
assert.equal(ok.ok, true)
assert.equal(ok.replayed, undefined)
assert.deepEqual(await balances("a"), [(await balances("a"))[0], 50])
assert.equal((await balances("b"))[1], 50)

// もう一度同じ source → 二重に動かさず前回の結果（残高不足でなくても減らない）
const again = await send("a", "b", 50, "resend-1")
assert.equal(again.ok, true)
assert.equal(again.replayed, true)
assert.equal((await balances("a"))[1], 50)
assert.equal((await balances("b"))[1], 50)

// 週をまたいだ送り直しでも、残高が足りなくても前回の結果を返す
await prepare("a", 0, 0)
const nextWeek = await send("a", "b", 50, "resend-1", Math.floor(Date.now() / 1000) + 8 * 86400)
assert.equal(nextWeek.ok, true)
assert.equal(nextWeek.replayed, true)
assert.equal((await balances("b"))[1], 50)
assert.equal((await db.queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM coin_support_transfers WHERE source = 'resend-1'"))?.n, 1)

console.log("coin-support-resend ok")
await d1.dispose()
process.exit(0)
