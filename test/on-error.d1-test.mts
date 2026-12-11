// 想定外のエラーは内部の文を返さず、requestId だけ返す（詳細はログ）
import assert from "node:assert/strict"
import { createTestD1 } from "./d1.mts"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const { app } = await import(`${API}/app.ts`)
const d1 = await createTestD1()
// GENLOG が無いと getGenlogDb が投げる（バインド名を含む内部の文）
const env = { DB: d1.DB, INTERNAL_API_TOKEN: "t" }
const logged: string[] = []
const err = console.error
console.error = (...a: unknown[]) => logged.push(a.join(" "))
let res: Response
try {
  res = await app.fetch(
    new Request("http://api.test/internal/d1/genlog/query", { method: "POST", headers: { authorization: "Bearer t", "content-type": "application/json" }, body: JSON.stringify({ sql: "SELECT 1" }) }),
    env,
    { waitUntil: () => {}, passThroughOnException: () => {} },
  )
} finally {
  console.error = err
}
const body = await res.json()
assert.equal(res.status, 500)
assert.equal(body.error, "Internal Server Error")
assert.ok(typeof body.requestId === "string" && body.requestId.length > 0)
assert.ok(!JSON.stringify(body).includes("GENLOG"), "内部の文を返さない")
assert.ok(logged.some((l) => l.includes("GENLOG") && l.includes(body.requestId)), "詳細はログに残る")
await d1.dispose()
console.log("on-error ok")
