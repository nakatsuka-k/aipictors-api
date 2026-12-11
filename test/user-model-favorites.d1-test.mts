// みんなのモデルのお気に入り（モデルライブラリの星）をテスト用の D1 で確かめる
import assert from "node:assert/strict"
import { Hono } from "hono"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const um = await import(`${API}/lib/user-models.ts`)
const { createUserModelsRoutes } = await import(`${API}/routes/user-models.ts`)

import { createTestD1 } from "./d1.mts"
const d1 = await createTestD1()
const db = d1.db
const NOW = 1_796_000_000

let seq = 0
const insertModel = async (m: Record<string, unknown>) => {
  const n = ++seq
  const row = {
    id: `f${String(n).padStart(11, "0")}`, user_id: "100", kind: "LORA", name: `model ${n}`, description: "", base_model: "SDXL",
    trigger_words: "", recommended_weight: 0.8, rating: "G", tags: "[]", thumbnail_url: `https://files.aipictors.com/t${n}`,
    sample_image_urls: "[]", sha256: String(n).padStart(64, "0"), size_bytes: 1000, r2_key: `models/${n}.safetensors`, status: "READY",
    use_count: 0, created_at: NOW - n, updated_at: NOW, ...m,
  }
  const keys = Object.keys(row)
  await db.execute(`INSERT INTO user_models (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row))
  return row.id as string
}

const a = await insertModel({})
const b = await insertModel({ kind: "CHECKPOINT" })
const priv = await insertModel({ is_private: 1, user_id: "200" })
const uploading = await insertModel({ status: "UPLOADING" })

// 追加（新しく入れた順に並ぶ）。2 回押しても 1 行
assert.deepEqual(await um.setUserModelFavorite(db, a, "1", true, NOW), { id: a, isFavorite: true })
await um.setUserModelFavorite(db, a, "1", true, NOW + 1)
await um.setUserModelFavorite(db, b, "1", true, NOW + 2)
const listed = await um.listFavoriteUserModels(db, "1")
assert.deepEqual(listed.ids, [b, a])
assert.deepEqual(listed.models.map((m: any) => m.id), [b, a])
// ほかの人のお気に入りには出ない
assert.deepEqual((await um.listFavoriteUserModels(db, "2")).ids, [])

// 外す
assert.deepEqual(await um.setUserModelFavorite(db, a, "1", false, NOW + 3), { id: a, isFavorite: false })
assert.deepEqual((await um.listFavoriteUserModels(db, "1")).ids, [b])
await um.setUserModelFavorite(db, a, "1", false, NOW + 3) // 入っていなくても失敗しない

// 他人の非公開・アップロード中・存在しない id は入れられない
for (const id of [priv, uploading, "zzzzzzzzzzzz", "bad id"]) {
  await assert.rejects(um.setUserModelFavorite(db, id, "1", true, NOW), (e: any) => e.status === 404, id)
}
// 本人の非公開は入れられる
assert.deepEqual(await um.setUserModelFavorite(db, priv, "200", true, NOW), { id: priv, isFavorite: true })
assert.deepEqual((await um.listFavoriteUserModels(db, "200")).ids, [priv])

// ログインしていない（userId なし）・favorite が真偽値でない
await assert.rejects(um.listFavoriteUserModels(db, ""), (e: any) => e.status === 403)
await assert.rejects(um.setUserModelFavorite(db, a, undefined, true, NOW), (e: any) => e.status === 403)
await assert.rejects(um.setUserModelFavorite(db, a, "1", "yes", NOW), (e: any) => e.status === 400)

// 使えなくなったモデルは一覧から外れる（行は残る）
await db.execute("UPDATE user_models SET status = 'DISABLED' WHERE id = $1", [b])
assert.deepEqual((await um.listFavoriteUserModels(db, "1")).ids, [])
await db.execute("UPDATE user_models SET status = 'READY' WHERE id = $1", [b])
assert.deepEqual((await um.listFavoriteUserModels(db, "1")).ids, [b])
// 作者が非公開にしたら、ほかの人のお気に入りからは見えない
await db.execute("UPDATE user_models SET is_private = 1 WHERE id = $1", [b])
assert.deepEqual((await um.listFavoriteUserModels(db, "1")).ids, [])

// ルート（GET /favorites/:userId は GET /:id に取られない）
{
  const routes = createUserModelsRoutes(async () => ({ db, bucket: {} as any, now: NOW }))
  const app = new Hono<any>()
  app.route("/internal/user-models", routes)
  const env = { INTERNAL_API_TOKEN: "t" }
  const headers = { authorization: "Bearer t", "content-type": "application/json" }
  const post = await app.request(`/internal/user-models/${a}/favorite`, { method: "POST", headers, body: JSON.stringify({ userId: "7", favorite: true }) }, env)
  assert.equal(post.status, 200)
  assert.deepEqual((await post.json()) as any, { error: null, data: { id: a, isFavorite: true } })
  const get = await app.request("/internal/user-models/favorites/7", { headers }, env)
  assert.equal(get.status, 200)
  const body = (await get.json()) as any
  assert.deepEqual(body.data.ids, [a])
  const bad = await app.request(`/internal/user-models/${a}/favorite`, { method: "POST", headers, body: JSON.stringify({ favorite: true }) }, env)
  assert.equal(bad.status, 403)
}

await d1.dispose()
console.log("ok user-model-favorites")
