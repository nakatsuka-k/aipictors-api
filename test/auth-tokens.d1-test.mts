// 内部・運営トークンの確認: 一致のときだけ通し、401 の応答にトークンの指紋を載せない
import assert from "node:assert/strict"
import { createTestD1 } from "./d1.mts"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const { tokensEqual } = await import(`${API}/lib/auth.ts`)
const { app } = await import(`${API}/app.ts`)
const d1 = await createTestD1()
const env = { DB: d1.DB, GENLOG: d1.GENLOG, INTERNAL_API_TOKEN: "internal-secret", ADMIN_API_TOKEN: "admin-secret" }
const call = async (path: string, token: string | null) => {
  const res = await app.fetch(new Request(`http://api.test${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }), env, { waitUntil: () => {}, passThroughOnException: () => {} })
  return { status: res.status, text: await res.text() }
}
assert.equal(tokensEqual("a", "a"), true)
assert.equal(tokensEqual("a", "b"), false)
assert.equal(tokensEqual("abc", "ab"), false)
assert.equal(tokensEqual(null, "a"), false)
assert.equal(tokensEqual("a", undefined), false)

const warn = console.warn
console.warn = () => {}
try {
  let r = await call("/internal/coins/1", "wrong")
  assert.equal(r.status, 401)
  assert.equal(JSON.parse(r.text).error, "Unauthorized")
  assert.ok(!/providedFp|expectedFp|hasExpected/.test(r.text), "指紋を応答に載せない")
  r = await call("/internal/coins/1", null)
  assert.equal(r.status, 401)
  r = await call("/admin/pricing", "wrong")
  assert.equal(r.status, 401)
  assert.equal(JSON.parse(r.text).error, "Unauthorized")
  r = await call("/admin/pricing", "admin-secret")
  assert.notEqual(r.status, 401)
} finally {
  console.warn = warn
}
await d1.dispose()
console.log("auth-tokens ok")
