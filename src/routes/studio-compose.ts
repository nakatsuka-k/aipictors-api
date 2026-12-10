// @ts-nocheck -- 周りのファイルに合わせて型は付けていない
// 3Dスタジオの「AIで構図」（lib/studio-compose.ts）。サイトの /api/studio/compose がログインを確かめてから内部トークンで呼ぶ。
// 回数・コインはここ（サーバー）で確かめる: 今日の 1 回分を取る → コインを使う → AI → 失敗・使えない答えならコインを返して回数も戻す
import { Hono as Hono2 } from "hono"
import { requireInternalAuth } from "../lib/auth"
import { isPremiumCoinGenerationDisabled } from "../lib/coins/generation-setting"
import { getDb, getNow } from "../lib/db"
import { json } from "../lib/json"
import {
  addStudioComposeUsage,
  consumeStudioComposeCoins,
  generateStudioComposeBlueprint,
  getStudioComposeUsage,
  parseStudioComposeCatalog,
  refundStudioComposeCoins,
  reserveStudioComposeSlot,
  STUDIO_COMPOSE_MAX_TEXT
} from "../lib/studio-compose"

export var studioRoutes = new Hono2()
studioRoutes.use("*", requireInternalAuth)

// 今日の回数と上限・1 回のコイン → { limit, used, remaining, planType, costCoins }
studioRoutes.get("/compose/usage/:userId", async (c) => {
  const db = await getDb(c.env)
  return json({ error: null, data: await getStudioComposeUsage(db, c.req.param("userId")) })
})

// { userId, text, locale, aspect, catalog } → { blueprint, usage, coins }
// 402 code "coins"（コイン不足）・429 code "limit"（今日の上限）・502 code "failed"（AI の失敗。コインは返す）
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
  // 今日の 1 回分を先に取る（同時に何度も押されても上限を超えない）
  const reserved = usage.remaining > 0 && (await reserveStudioComposeSlot(db, { userId, limit: usage.limit, now }))
  if (!reserved) {
    return json({ error: "daily limit reached", code: "limit", data: { usage: { ...usage, used: usage.limit, remaining: 0 } } }, 429)
  }
  const after = { ...usage, used: usage.used + 1, remaining: Math.max(0, usage.remaining - 1) }
  const freeOnly = await isPremiumCoinGenerationDisabled(c.env.SYSTEM_CORE ?? null, userId)
  const paid = await consumeStudioComposeCoins(db, { userId, freeOnly })
  if (!paid.ok) {
    await addStudioComposeUsage(db, { userId, count: -1, now })
    return json(
      { error: "insufficient coins", code: "coins", data: { usage, freeOnly, costCoins: usage.costCoins } },
      402
    )
  }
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
        usage: after,
        coins: {
          freeSpent: paid.freeSpent,
          premiumSpent: paid.premiumSpent,
          freeBalance: paid.summary?.freeBalance ?? null,
          premiumBalance: paid.summary?.premiumBalance ?? null
        }
      }
    })
  } catch (error) {
    console.warn("studio compose failed", error instanceof Error ? error.message : error)
    await refundStudioComposeCoins(db, {
      userId,
      freeSpent: Number(paid.freeSpent ?? 0),
      premiumSpent: Number(paid.premiumSpent ?? 0),
      now
    }).catch((e) => console.error("studio compose refund failed", userId, e))
    await addStudioComposeUsage(db, { userId, count: -1, now }).catch(() => {})
    return json({ error: "compose failed", code: "failed", data: { usage } }, 502)
  }
})
