// @ts-nocheck -- 他のルートと同じく型は後で付ける
// 生成の構成の URL: 生成設定（モデル・プロンプト・サイズ・Seed など）と 3D スタジオのシーンを丸ごと保存して、短い ID で誰でも開けるようにする
import { Hono as Hono2 } from "hono"
import { literal, nullable, object, optional, safeParse, string, union } from "valibot"
import { requireInternalAuth } from "../lib/auth"
import { getDb, getNow } from "../lib/db"
import { json } from "../lib/json"

/** 1 件の大きさの上限（シーンの JSON を含む。普通は 10〜60KB） */
export const RECIPE_MAX_BYTES = 300_000
/** 1 人が 1 日に作れる数 */
export const RECIPE_DAILY_LIMIT = 300

const ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789"
export const newRecipeId = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(10))
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("")
}

const createSchema = object({
  userId: string(),
  kind: union([literal("studio"), literal("generation")]),
  sourceNanoid: optional(nullable(string())),
  /** 投稿した作品に付けるとき、その作品の ID（持ち主の確認は呼ぶ側で済ませる） */
  workId: optional(nullable(string())),
  data: string(),
})

export const generationRecipeRoutes = new Hono2()
generationRecipeRoutes.use("*", requireInternalAuth)

generationRecipeRoutes.post("/", async (c) => {
  const parsed = safeParse(createSchema, await c.req.json())
  if (!parsed.success) return json({ error: "Invalid body" }, 400)
  const { userId, kind, sourceNanoid, data } = parsed.output
  const workId = parsed.output.workId && /^[0-9]{1,12}$/.test(parsed.output.workId) ? parsed.output.workId : null
  if (new TextEncoder().encode(data).length > RECIPE_MAX_BYTES) return json({ error: "Recipe too large" }, 413)
  try {
    JSON.parse(data)
  } catch {
    return json({ error: "Invalid recipe JSON" }, 400)
  }
  const db = await getDb(c.env)
  const now = getNow()
  // 同じ履歴から何度押しても同じ URL を返す（中身が同じなら）
  if (sourceNanoid) {
    const existing = await db.queryOne(
      "SELECT id, data FROM generation_recipes WHERE user_id = $1 AND source_nanoid = $2 ORDER BY created_at DESC LIMIT 1",
      [userId, sourceNanoid],
    )
    if (existing && existing.data === data) {
      if (workId) await db.execute("UPDATE generation_recipes SET work_id = $1 WHERE id = $2", [workId, existing.id])
      return json({ error: null, data: { id: existing.id } })
    }
  }
  const count = await db.queryOne(
    "SELECT COUNT(*) AS n FROM generation_recipes WHERE user_id = $1 AND created_at > $2",
    [userId, now - 86400],
  )
  if (Number(count?.n ?? 0) >= RECIPE_DAILY_LIMIT) return json({ error: "Too many recipes today" }, 429)
  const id = newRecipeId()
  await db.execute(
    "INSERT INTO generation_recipes(id, user_id, kind, source_nanoid, work_id, data, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    [id, userId, kind, sourceNanoid ?? null, workId, data, now],
  )
  return json({ error: null, data: { id } })
})

/** 公開: ID から中身を返す（作った人の ID は返さない） */
export const publicGenerationRecipeRoutes = new Hono2()
/** 公開: 作品に付いている構成（いちばん新しいもの）の ID と種類だけ返す */
publicGenerationRecipeRoutes.get("/by-work/:workId", async (c) => {
  const workId = c.req.param("workId")
  if (!/^[0-9]{1,12}$/.test(workId)) return json({ error: null, data: null })
  const db = await getDb(c.env)
  const row = await db.queryOne(
    "SELECT id, kind FROM generation_recipes WHERE work_id = $1 ORDER BY created_at DESC LIMIT 1",
    [workId],
  )
  return json({ error: null, data: row ? { id: row.id, kind: row.kind } : null })
})
publicGenerationRecipeRoutes.get("/:id", async (c) => {
  const id = c.req.param("id")
  if (!/^[a-z0-9]{6,16}$/.test(id)) return json({ error: "Not found" }, 404)
  const db = await getDb(c.env)
  const row = await db.queryOne("SELECT id, kind, data, created_at FROM generation_recipes WHERE id = $1", [id])
  if (!row) return json({ error: "Not found" }, 404)
  c.executionCtx?.waitUntil?.(db.execute("UPDATE generation_recipes SET opens_count = opens_count + 1 WHERE id = $1", [id]).catch(() => {}))
  return json({ error: null, data: { id: row.id, kind: row.kind, data: JSON.parse(row.data), createdAt: Number(row.created_at) } })
})
