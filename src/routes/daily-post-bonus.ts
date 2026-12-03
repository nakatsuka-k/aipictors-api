// @ts-nocheck -- 周りのファイルに合わせて型は付けていない
// 毎日の投稿ボーナス（lib/daily-post-bonus.ts）
import { Hono as Hono2 } from "hono"
import { object, safeParse, string } from "valibot"
import { requireInternalAuth } from "../lib/auth"
import { getDb, getNow } from "../lib/db"
import { estimateDailyPostBonus, getDailyPostBonusStats, getDailyPostBonusStatus, jstDay } from "../lib/daily-post-bonus"
import { json } from "../lib/json"

export var dailyPostBonusStatusSchema = object({ userId: string() })

export var dailyPostBonusRoutes = new Hono2()
dailyPostBonusRoutes.use("*", requireInternalAuth)

// 投稿完了画面・ホーム・マイページに出す内容（今日の達成・連続日数）
dailyPostBonusRoutes.post("/status", async (c) => {
  const parsed = safeParse(dailyPostBonusStatusSchema, await c.req.json())
  if (!parsed.success) {
    return json({ error: "Invalid body" }, 400)
  }
  const db = await getDb(c.env)
  return json({ error: null, data: await getDailyPostBonusStatus({ db, core: c.env.SYSTEM_CORE ?? null, env: c.env, userId: parsed.output.userId }) })
})

// 運営用: 直近 N 日の付与数・コインの合計・付けなかった件数
dailyPostBonusRoutes.get("/stats", async (c) => {
  const days = Math.min(Math.max(Number.parseInt(c.req.query("days") ?? "7", 10) || 7, 1), 90)
  const db = await getDb(c.env)
  return json({ error: null, data: { days, ...(await getDailyPostBonusStats(db, jstDay(getNow() - (days - 1) * 86400))) } })
})

// 運営用: 導入前の見込み（直近 N 日の投稿から、対象になる人数と 1 日の付与コインを数える。何も付けない・書かない）
dailyPostBonusRoutes.get("/estimate", async (c) => {
  if (!c.env.SYSTEM_CORE) {
    return json({ error: "SYSTEM_CORE is not bound" }, 503)
  }
  const days = Math.min(Math.max(Number.parseInt(c.req.query("days") ?? "7", 10) || 7, 1), 14)
  return json({ error: null, data: await estimateDailyPostBonus({ core: c.env.SYSTEM_CORE, days }) })
})
