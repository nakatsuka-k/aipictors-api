// @ts-nocheck -- 周りのファイルに合わせて型は付けていない
import { grantCoins } from "./coins"
import { getNow } from "./db"
import { toWorkTime } from "./daily-post-bonus"

/**
 * 期間限定の企画のコイン（表は migrations/gen/0049）
 * - 参加賞: 期間中に企画のタグを付けて公開した人に、1 人 1 回フリーコイン（期限なし）。投稿から 1 時間たっても公開のままの作品だけ。5 分ごとの定期処理で付ける
 * - 抽選: 期間が終わったら、参加賞を受け取った人（作品がまだ公開のまま）から運営が /internal/limited-events/:id/draw で選ぶ。フリーコイン（期限なし）
 * - 毎日の投稿ボーナスと同じく、同じ人の前の作品と同じ画像・同じ IP で 3 人目以降は付けない
 * - 付けるのはフリーコインだけ（クリエイター報酬には回らない）。期限なしのフリーコインは、期限のあるコインより後に使われる（consume は expires_at の早い順）
 */
export var CAMPAIGNS = [
  {
    id: "year-end-2026",
    name: "2026年振り返りキャンペーン",
    tag: "!今年の1枚2026",
    // works.time と同じ形（JST の壁時計）
    startTime: "2026-12-12T00:00:00",
    endTime: "2026-12-31T23:59:59",
    entryCoins: 300,
    lotteryCoins: 5000,
    lotteryWinners: 10,
  },
]
export var CAMPAIGN_HOLD_SECONDS = 3600
export var CAMPAIGN_MAX_USERS_PER_IP = 2
// ぴくたーちゃん（公式キャラの bot）は対象外
var EXCLUDED_USER_IDS = new Set(["22024"])
var BATCH_LIMIT = 200

export var findCampaign = (id) => CAMPAIGNS.find((campaign) => campaign.id === id) ?? null

var coreAll = async (core, sql, ...params) => (await core.prepare(sql).bind(...params).all()).results ?? []

var fetchTagId = async (core, tag) => {
  const row = await core.prepare("SELECT id FROM tags WHERE name = ?1").bind(tag).first()
  return row ? Number(row.id) : null
}

/** タグの付いた期間内の公開の作品（work_tags の主キー tag_id で絞る） */
var fetchTaggedWorks = (core, tagId, campaign, untilTime) =>
  coreAll(
    core,
    `SELECT w.id, w.userId AS user_id, w.time, w.image_hash_sha256 AS hash
       FROM work_tags wt JOIN works w ON w.id = wt.work_id
      WHERE wt.tag_id = ?1 AND coalesce(wt.is_deleted, 0) = 0
        AND w.time >= ?2 AND w.time <= ?3
        AND w.is_deleted = 0 AND w.adminViewMode = 0 AND w.viewMode = 0
      ORDER BY w.time ASC, w.id ASC`,
    tagId,
    campaign.startTime,
    untilTime < campaign.endTime ? untilTime : campaign.endTime,
  )

var isDuplicateImage = async (core, work) => {
  if (!work.hash) return false
  const row = await core
    .prepare("SELECT 1 AS hit FROM works WHERE userId = ?1 AND image_hash_sha256 = ?2 AND id < ?3 LIMIT 1")
    .bind(Number(work.user_id), work.hash, Number(work.id))
    .first()
  return row !== null && row !== undefined
}

/** この企画ですでに受け取った人のうち、この人と同じ IP を使っている人の数 */
var countSharedIpEntries = async (db, core, campaignId, userId) => {
  const ips = (await coreAll(core, "SELECT ip FROM ip_bindings WHERE user_id = ?1", Number(userId))).map((row) => String(row.ip))
  if (ips.length === 0) return 0
  const others = await coreAll(
    core,
    "SELECT DISTINCT user_id FROM ip_bindings WHERE ip IN (SELECT value FROM json_each(?1)) AND user_id <> ?2 LIMIT 200",
    JSON.stringify(ips),
    Number(userId),
  )
  if (others.length === 0) return 0
  const row = await db.queryOne(
    "SELECT count(*) AS count FROM campaign_entries WHERE campaign_id = $1 AND user_id IN (SELECT value FROM json_each($2))",
    [campaignId, JSON.stringify(others.map((r) => String(r.user_id)))],
  )
  return Number(row?.count ?? 0)
}

/** 期限なしのフリーコインを付けて、次に画面を開いたときのお知らせを積む */
var grantFreeCoins = async (db, props) => {
  const now = getNow()
  await grantCoins({
    db,
    userId: String(props.userId),
    freeCoins: props.amount,
    premiumCoins: 0,
    kind: "GRANT",
    reason: props.reason,
    source: props.source,
    now,
    freeExpiresAt: null,
  })
  await db.execute(
    `INSERT INTO coin_pending_events(user_id, kind, message, free_coins, premium_coins, created_at)
     VALUES ($1, 'GRANT', $2, $3, 0, $4)`,
    [String(props.userId), props.message, props.amount, now],
  )
}

/** 5 分ごとの定期処理。期間中（と終わってから 1 時間）だけ動き、それ以外は何も読まない */
export var runCampaignJob = async (props) => {
  const { db, core } = props
  const now = props.now ?? getNow()
  const summary = { checked: 0, granted: 0, skipped: 0 }
  if (!core) return summary
  const nowTime = toWorkTime(now)
  const untilTime = toWorkTime(now - CAMPAIGN_HOLD_SECONDS)
  for (const campaign of CAMPAIGNS) {
    if (nowTime < campaign.startTime || untilTime > toWorkTime(fromTime(campaign.endTime) + CAMPAIGN_HOLD_SECONDS * 2)) continue
    const tagId = await fetchTagId(core, campaign.tag)
    if (tagId === null) continue
    const works = await fetchTaggedWorks(core, tagId, campaign, untilTime)
    summary.checked += works.length
    if (works.length === 0) continue
    const [entered, skippedWorks] = await Promise.all([
      db.query("SELECT user_id FROM campaign_entries WHERE campaign_id = $1", [campaign.id]),
      db.query("SELECT work_id FROM campaign_skips WHERE campaign_id = $1", [campaign.id]),
    ])
    const enteredUsers = new Set(entered.map((row) => String(row.user_id)))
    const skippedIds = new Set(skippedWorks.map((row) => Number(row.work_id)))
    let handled = 0
    for (const work of works) {
      const userId = String(work.user_id)
      if (enteredUsers.has(userId) || skippedIds.has(Number(work.id))) continue
      if (handled >= BATCH_LIMIT) break
      handled += 1
      const skip = async (reason) => {
        summary.skipped += 1
        await db.execute(
          "INSERT INTO campaign_skips(campaign_id, work_id, user_id, reason, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
          [campaign.id, Number(work.id), userId, reason, now],
        )
        console.log(JSON.stringify({ event: "campaign.entry_skipped", campaign: campaign.id, reason, userId, workId: Number(work.id) }))
      }
      if (EXCLUDED_USER_IDS.has(userId)) {
        await skip("excluded_user")
        continue
      }
      if (await isDuplicateImage(core, work)) {
        await skip("duplicate_image")
        continue
      }
      if ((await countSharedIpEntries(db, core, campaign.id, userId)) >= CAMPAIGN_MAX_USERS_PER_IP) {
        await skip("shared_ip")
        continue
      }
      const claimed = await db.executeResult(
        `INSERT INTO campaign_entries(campaign_id, user_id, work_id, coins, created_at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (campaign_id, user_id) DO NOTHING`,
        [campaign.id, userId, Number(work.id), campaign.entryCoins, now],
      )
      if (claimed.rowCount === 0) continue
      try {
        await grantFreeCoins(db, {
          userId,
          amount: campaign.entryCoins,
          reason: `${campaign.name} 参加賞`,
          source: `campaign_entry:${campaign.id}:${userId}`,
          message: `🎉 ${campaign.name}の参加賞: フリーコイン${campaign.entryCoins}枚が付与されました（期限なし）。`,
        })
      } catch (error) {
        // 付けられなかったら行を消して、次の回にもう一度
        await db.execute("DELETE FROM campaign_entries WHERE campaign_id = $1 AND user_id = $2", [campaign.id, userId])
        console.error("[campaigns] failed to grant", { campaign: campaign.id, workId: work.id, message: error instanceof Error ? error.message : String(error) })
        return { ...summary, failed: true }
      }
      enteredUsers.add(userId)
      summary.granted += 1
      console.log(JSON.stringify({ event: "campaign.entry_granted", campaign: campaign.id, userId, workId: Number(work.id), coins: campaign.entryCoins }))
    }
  }
  return summary
}

var fromTime = (time) => Math.floor(Date.parse(`${time}Z`) / 1e3) - 9 * 3600

/** 運営用: 参加数・付けなかった数・当選者 */
export var getCampaignStats = async (db, campaign) => {
  const [entries, skips, winners] = await Promise.all([
    db.queryOne("SELECT count(*) AS users, coalesce(sum(coins), 0) AS coins FROM campaign_entries WHERE campaign_id = $1", [campaign.id]),
    db.query("SELECT reason, count(*) AS count FROM campaign_skips WHERE campaign_id = $1 GROUP BY reason", [campaign.id]),
    db.query("SELECT user_id, work_id, coins, created_at FROM campaign_winners WHERE campaign_id = $1 ORDER BY created_at", [campaign.id]),
  ])
  return { campaign, entries, skips, winners }
}

var pickRandom = (items, count) => {
  const copied = [...items]
  for (let i = copied.length - 1; i > 0; i -= 1) {
    const random = new Uint32Array(1)
    crypto.getRandomValues(random)
    const j = random[0] % (i + 1)
    ;[copied[i], copied[j]] = [copied[j], copied[i]]
  }
  return copied.slice(0, count)
}

/**
 * 抽選（期間が終わってから運営が呼ぶ）。参加賞を受け取った人のうち、その作品がまだ公開のままの人から選ぶ
 * dryRun のときは対象の人数だけ返して何も付けない。すでに当選者がいれば、足りない人数だけ選ぶ（やり直しても二重に付かない）
 */
export var drawCampaignLottery = async (props) => {
  const { db, core, campaign } = props
  const now = props.now ?? getNow()
  if (toWorkTime(now) <= campaign.endTime) return { error: "campaign_not_ended" }
  const [entries, winners] = await Promise.all([
    db.query("SELECT user_id, work_id FROM campaign_entries WHERE campaign_id = $1", [campaign.id]),
    db.query("SELECT user_id FROM campaign_winners WHERE campaign_id = $1", [campaign.id]),
  ])
  const won = new Set(winners.map((row) => String(row.user_id)))
  const candidates = []
  for (const entry of entries) {
    if (won.has(String(entry.user_id))) continue
    const row = await core
      .prepare("SELECT 1 AS hit FROM works WHERE id = ?1 AND is_deleted = 0 AND adminViewMode = 0 AND viewMode = 0")
      .bind(Number(entry.work_id))
      .first()
    if (row) candidates.push(entry)
  }
  const needed = Math.max(0, campaign.lotteryWinners - won.size)
  if (props.dryRun) return { candidates: candidates.length, alreadyWon: won.size, needed }
  const picked = pickRandom(candidates, needed)
  for (const entry of picked) {
    const userId = String(entry.user_id)
    const claimed = await db.executeResult(
      `INSERT INTO campaign_winners(campaign_id, user_id, work_id, coins, created_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (campaign_id, user_id) DO NOTHING`,
      [campaign.id, userId, Number(entry.work_id), campaign.lotteryCoins, now],
    )
    if (claimed.rowCount === 0) continue
    await grantFreeCoins(db, {
      userId,
      amount: campaign.lotteryCoins,
      reason: `${campaign.name} 当選`,
      source: `campaign_lottery:${campaign.id}:${userId}`,
      message: `🎁 ${campaign.name}の抽選に当選しました！フリーコイン${campaign.lotteryCoins.toLocaleString("ja-JP")}枚が付与されました（期限なし）。`,
    })
    console.log(JSON.stringify({ event: "campaign.lottery_won", campaign: campaign.id, userId, workId: Number(entry.work_id), coins: campaign.lotteryCoins }))
  }
  return { candidates: candidates.length, winners: picked.map((entry) => ({ userId: String(entry.user_id), workId: Number(entry.work_id) })) }
}
