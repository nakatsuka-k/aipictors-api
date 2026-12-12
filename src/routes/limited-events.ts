// @ts-nocheck -- 周りのファイルに合わせて型は付けていない
// 期間限定の企画（投稿企画）の参加賞と抽選（lib/limited-events.ts）。運営用
import { Hono as Hono2 } from "hono"
import { requireInternalAuth } from "../lib/auth"
import { drawCampaignLottery, findCampaign, getCampaignStats } from "../lib/limited-events"
import { getDb } from "../lib/db"
import { json } from "../lib/json"

export var limitedEventRoutes = new Hono2()
limitedEventRoutes.use("*", requireInternalAuth)

// 参加数・付けなかった数・当選者
limitedEventRoutes.get("/:id/stats", async (c) => {
  const campaign = findCampaign(c.req.param("id"))
  if (!campaign) return json({ error: "Not found" }, 404)
  return json({ error: null, data: await getCampaignStats(await getDb(c.env), campaign) })
})

// 抽選（?dryRun=1 で対象の人数だけ）
limitedEventRoutes.post("/:id/draw", async (c) => {
  const campaign = findCampaign(c.req.param("id"))
  if (!campaign) return json({ error: "Not found" }, 404)
  if (!c.env.SYSTEM_CORE) return json({ error: "SYSTEM_CORE is not bound" }, 503)
  const result = await drawCampaignLottery({ db: await getDb(c.env), core: c.env.SYSTEM_CORE, campaign, dryRun: c.req.query("dryRun") === "1" })
  if (result.error) return json({ error: result.error }, 409)
  return json({ error: null, data: result })
})
