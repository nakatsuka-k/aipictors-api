// @ts-nocheck -- 周りのファイルに合わせて型は付けていない
// 3Dスタジオの「AIで構図」（lib/studio-compose.ts）。サイトの /api/studio/compose がログインを確かめてから内部トークンで呼ぶ
import { Hono as Hono2 } from "hono"
import { requireInternalAuth } from "../lib/auth"
import { getDb, getNow } from "../lib/db"
import { json } from "../lib/json"
import {
  addStudioComposeUsage,
  generateStudioComposeBlueprint,
  getStudioComposeUsage,
  parseStudioComposeCatalog,
  STUDIO_COMPOSE_MAX_TEXT
} from "../lib/studio-compose"

export var studioRoutes = new Hono2()
studioRoutes.use("*", requireInternalAuth)

// 今日の回数と上限 → { limit, used, remaining, planType }
studioRoutes.get("/compose/usage/:userId", async (c) => {
  const db = await getDb(c.env)
  return json({ error: null, data: await getStudioComposeUsage(db, c.req.param("userId")) })
})

// { userId, text, locale, aspect, catalog } → { blueprint, usage }
studioRoutes.post("/compose", async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const userId = body.userId ? String(body.userId) : ""
  const text = typeof body.text === "string" ? body.text.trim() : ""
  if (!userId) return json({ error: "userId is required" }, 400)
  if (text.length === 0) return json({ error: "text is required", code: "empty" }, 400)
  if (text.length > STUDIO_COMPOSE_MAX_TEXT) {
    return json({ error: `text must be ${STUDIO_COMPOSE_MAX_TEXT} characters or fewer`, code: "too_long" }, 400)
  }
  const catalog = parseStudioComposeCatalog(body.catalog)
  if (catalog === null) return json({ error: "invalid catalog" }, 400)
  const aspect = Math.min(2.5, Math.max(0.4, Number(body.aspect) || 1))

  const db = await getDb(c.env)
  const now = getNow()
  const usage = await getStudioComposeUsage(db, userId, now)
  if (usage.remaining <= 0) {
    return json({ error: "daily limit reached", code: "limit", data: { usage } }, 429)
  }
  // 先に 1 回分を数える（同時に何度も押されても上限を大きく超えないように）。失敗したら戻す
  await addStudioComposeUsage(db, { userId, count: 1, now })
  try {
    const result = await generateStudioComposeBlueprint({
      apiKey: c.env.GEMINI_API_KEY,
      catalog,
      text,
      aspect
    })
    await addStudioComposeUsage(db, {
      userId,
      count: 0,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      now
    })
    return json({
      error: null,
      data: {
        blueprint: result.blueprint,
        model: result.model,
        tokens: { input: result.inputTokens, output: result.outputTokens },
        usage: { ...usage, used: usage.used + 1, remaining: Math.max(0, usage.remaining - 1) }
      }
    })
  } catch (error) {
    console.warn("studio compose failed", error instanceof Error ? error.message : error)
    await addStudioComposeUsage(db, { userId, count: -1, now }).catch(() => {})
    return json({ error: "compose failed", code: "failed" }, 502)
  }
})
