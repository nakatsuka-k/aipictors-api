// 生成の構成の URL（routes/generation-recipes.ts）
import assert from "node:assert/strict"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const { app } = await import(`${API}/app.ts`)
import { createTestD1 } from "./d1.mts"
const d1 = await createTestD1()
const env: Record<string, unknown> = { DB: d1.DB, GENLOG: d1.GENLOG, INTERNAL_API_TOKEN: "internal" }
const ctx = { waitUntil: (p: Promise<unknown>) => p, passThroughOnException: () => {} }
const call = async (method: string, path: string, body?: unknown, auth = true) => {
  const res = await app.fetch(new Request(`http://api.test${path}`, {
    method, headers: { ...(auth ? { authorization: "Bearer internal" } : {}), "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  }), env, ctx)
  return { status: res.status, body: (await res.json()) as { error: string | null; data: any } }
}

const data = JSON.stringify({ v: 1, config: { prompt: "1girl" }, sceneJson: "{}" })
const a = await call("POST", "/internal/generation-recipes", { userId: "7", kind: "studio", sourceNanoid: "abc", data })
assert.equal(a.status, 200); assert.match(a.body.data.id, /^[a-z0-9]{10}$/)
// 同じ履歴・同じ中身は同じ ID
const b = await call("POST", "/internal/generation-recipes", { userId: "7", kind: "studio", sourceNanoid: "abc", data })
assert.equal(b.body.data.id, a.body.data.id)
// 認証なしでは作れない
assert.equal((await call("POST", "/internal/generation-recipes", { userId: "7", kind: "studio", data }, false)).status, 401)
// 壊れた JSON は 400
assert.equal((await call("POST", "/internal/generation-recipes", { userId: "7", kind: "studio", data: "{" })).status, 400)
// 公開で読める（作った人は返さない）
const g = await call("GET", `/api/generation-recipes/${a.body.data.id}`, undefined, false)
assert.equal(g.status, 200); assert.equal(g.body.data.kind, "studio"); assert.equal(g.body.data.data.config.prompt, "1girl"); assert.equal(g.body.data.userId, undefined)
assert.equal((await call("GET", "/api/generation-recipes/zzzzzzzzzz", undefined, false)).status, 404)
assert.equal((await call("GET", "/api/generation-recipes/..%2Fx", undefined, false)).status, 404)
// 作品に付ける: 同じ履歴・同じ中身なら同じ ID のまま作品を付ける
assert.equal((await call("GET", "/api/generation-recipes/by-work/123", undefined, false)).body.data, null)
const w = await call("POST", "/internal/generation-recipes", { userId: "7", kind: "studio", sourceNanoid: "abc", workId: "123", data })
assert.equal(w.body.data.id, a.body.data.id)
const bw = await call("GET", "/api/generation-recipes/by-work/123", undefined, false)
assert.equal(bw.body.data.id, a.body.data.id); assert.equal(bw.body.data.kind, "studio")
// 新しく作るときも作品を付ける
const n = await call("POST", "/internal/generation-recipes", { userId: "7", kind: "generation", sourceNanoid: "def", workId: "456", data })
assert.equal((await call("GET", "/api/generation-recipes/by-work/456", undefined, false)).body.data.id, n.body.data.id)
// 数字以外の作品 ID は付けない・読まない
await call("POST", "/internal/generation-recipes", { userId: "7", kind: "generation", sourceNanoid: "ghi", workId: "x'1", data })
assert.equal((await call("GET", "/api/generation-recipes/by-work/x1", undefined, false)).body.data, null)
console.log("generation-recipes ok")
await d1.dispose()
