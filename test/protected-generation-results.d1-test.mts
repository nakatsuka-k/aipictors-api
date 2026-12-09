// 保護した生成履歴の一覧・件数（protected_generation_results とトリガー。migrations/genlog/0007）
import assert from "node:assert/strict"
import { createTestD1 } from "./d1.mts"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const gen = await import(`${API}/lib/image-generation.ts`)
const d1 = await createTestD1()
const g = d1.GENLOG

const insert = async (id: number, userId: number, opts: { protectedNow?: number; status?: string; deleted?: number } = {}) => {
  await g.prepare(
    `INSERT INTO image_generation_results (id, user_id, request_content, request_time, image_url, generation_time, status, nanoid, platform, uuid, is_protected, is_deleted)
     VALUES (?1, ?2, '{}', ?3, 'https://x/a.png', ?3, ?4, ?5, 'web', ?5, ?6, ?7)`,
  ).bind(id, userId, `2026-12-0${(id % 9) + 1} 00:00:00`, opts.status ?? "done", `n${id}`, opts.protectedNow ?? 0, opts.deleted ?? 0).run()
}
const protect = (id: number, v: number) => g.prepare("UPDATE image_generation_results SET is_protected = ?2 WHERE id = ?1").bind(id, v).run()
const list = async (userId: number) =>
  (await gen.listImageGenerationResultsForUser(d1.genlog, { userId, where: { isProtected: true }, take: 50, skip: 0 })).map((r: any) => Number(r.id))
const count = (userId: number) => gen.countProtectedImageGenerationResultsForUser(d1.genlog, userId)

for (let i = 1; i <= 8; i++) await insert(i, 7)
await insert(20, 8)
await insert(30, 7, { protectedNow: 1 }) // 作った時点で保護（INSERT のトリガー）

await protect(2, 1)
await protect(5, 1)
await protect(20, 1)
assert.deepEqual((await list(7)).sort((a, b) => a - b), [2, 5, 30])
assert.equal(await count(7), 3)
assert.deepEqual(await list(8), [20])

// 外すと消える。もう一度保護しても 1 行
await protect(5, 0)
await protect(2, 1)
assert.deepEqual((await list(7)).sort((a, b) => a - b), [2, 30])
assert.equal(await count(7), 2)

// 消した履歴（is_deleted）・失敗は出さない
await g.prepare("UPDATE image_generation_results SET is_deleted = 1 WHERE id = 30").run()
assert.deepEqual(await list(7), [2])
assert.equal(await count(7), 1)

// 行ごと消すと表からも消える
await g.prepare("DELETE FROM image_generation_results WHERE id = 2").run()
assert.equal((await g.prepare("SELECT COUNT(*) AS c FROM protected_generation_results WHERE user_id = 7").first()).c, 1) // 30 は is_deleted だけなので残る
assert.deepEqual(await list(7), [])

// 保護を指定しない一覧は今までどおり
const all = await gen.listImageGenerationResultsForUser(d1.genlog, { userId: 7, where: {}, take: 50, skip: 0 })
assert.equal(all.length, 7)
const notProtected = await gen.listImageGenerationResultsForUser(d1.genlog, { userId: 7, where: { isProtected: false }, take: 50, skip: 0 })
assert.equal(notProtected.length, 7)

// 実行計画: 保護だけのときは user_id の索引で全部読まない
const plan = await g.prepare(
  "EXPLAIN QUERY PLAN SELECT id FROM image_generation_results WHERE +user_id = 7 AND id IN (SELECT result_id FROM protected_generation_results WHERE user_id = 7) AND is_protected = TRUE AND is_deleted = FALSE ORDER BY request_time DESC",
).all()
const detail = plan.results.map((r: any) => r.detail).join(" | ")
assert.ok(!detail.includes("idx_image_generation_results_user_id_request_time"), detail)

await d1.dispose()
console.log("ok protected-generation-results")
