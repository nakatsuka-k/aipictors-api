// 管理画面のコイン履歴: ユーザ指定あり（窓関数）となし（期間で絞った 1 ページ + 行ごとの累計）で同じ累計になる
import assert from "node:assert/strict"
import { createTestD1 } from "./d1.mts"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const { getAdminCoinHistory } = await import(`${API}/lib/coins/summary.ts`)
const d1 = await createTestD1()
const db = d1.db
const now = Math.floor(Date.now() / 1000)

const add = (user: string, type: string, delta: number, at: number, kind = "GRANT") =>
  db.execute("INSERT INTO coin_ledger(user_id, coin_type, delta, kind, created_at) VALUES ($1, $2, $3, $4, $5)", [user, type, delta, kind, at])
await add("a", "FREE", 10, now - 100)
await add("b", "FREE", 5, now - 90)
await add("a", "PREMIUM", 20, now - 80)
await add("a", "FREE", -3, now - 70, "CONSUME")
await add("b", "PREMIUM", 7, now - 60)
await add("a", "FREE", 4, now - 50)
await add("a", "FREE", 1, now - 400000) // 期間の外（ユーザ指定なしの既定は直近 1 日）

const byUser = await getAdminCoinHistory({ db, userId: "a", from: now - 1000, to: null, limit: 50, offset: 0 })
const all = await getAdminCoinHistory({ db, userId: null, from: null, to: null, limit: 50, offset: 0 })
assert.equal(Number(byUser.totalCount), 4)
assert.equal(Number(all.totalCount), 6, "期間なしでも直近 1 日に絞る（400000 秒前は入らない）")
const key = (r) => `${r.userId}/${r.coinType}/${r.delta}`
for (const item of byUser.items) {
  const same = all.items.find((x) => String(x.id) === String(item.id))
  assert.ok(same, "ユーザ指定なしの結果にもある")
  assert.equal(Number(same.runningFreeBalance), Number(item.runningFreeBalance), key(item))
  assert.equal(Number(same.runningPremiumBalance), Number(item.runningPremiumBalance), key(item))
  assert.equal(Number(same.runningTotalBalance), Number(item.runningTotalBalance), key(item))
}
const newestA = byUser.items[0]
assert.equal(Number(newestA.runningFreeBalance), 12) // 1 + 10 - 3 + 4（期間の外の 1 も累計には入る）
console.log("admin-coin-history ok")
await d1.dispose()
