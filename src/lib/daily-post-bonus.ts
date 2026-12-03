// @ts-nocheck -- 周りのファイルに合わせて型は付けていない
import { applyCoinDelta } from "./coins"
import { getNow } from "./db"

/**
 * 毎日の投稿ボーナス
 * - その日（JST の暦日）はじめての公開投稿で 50 フリーコイン。1 日 1 回まで
 * - 7 日連続で達成するたびに、さらに 150 フリーコイン（途切れたら 0 日から数え直す）
 * - 付けるのはフリーコイン（プレミアムコインではないので、クリエイター報酬には回らない）。紹介特典と同じ 7 日有効
 * - 投稿の直後には付けない。投稿から 1 時間たっても公開のまま（削除・非表示・限定になっていない）の作品だけが対象で、5 分ごとの定期処理で付ける
 * - 同じ人が前に出した画像と同じ画像（image_hash_sha256）の投稿、同じ IP を使う別のアカウントが同じ日にすでに受け取っている場合
 *   （家族などを考えて 1 つの IP で 1 日 2 人まで）は付けない。付けなかった分は daily_post_bonus_skips に残す
 * - 数字は /internal/daily-post-bonus/status で画面に返すので、フロントには書かない（規約の文 app/assets/premium-coins-policy*.md の 4-3 だけ直す）
 */
export var DAILY_POST_BONUS = { coins: 50, streakDays: 7, streakBonusCoins: 150 }
export var DAILY_POST_BONUS_COIN_TTL_SECONDS = 7 * 86400
// 投稿からこの時間がたってはじめて対象にする
export var DAILY_POST_BONUS_HOLD_SECONDS = 3600
// 1 つの IP で、同じ日に受け取れるアカウントの数
export var DAILY_POST_BONUS_MAX_USERS_PER_IP = 2
var BATCH_LIMIT = 500

/** 止めるときは wrangler の var DAILY_POST_BONUS_ENABLED を "" か "0" にしてデプロイ（止めている間の投稿は、再開しても付かない） */
export var isDailyPostBonusEnabled = (env) => {
  const value = env?.DAILY_POST_BONUS_ENABLED
  if (value === undefined || value === null) return true
  return !["", "0", "false", "off"].includes(String(value).trim().toLowerCase())
}

/** UNIX 秒 → works.time と同じ形（JST の壁時計。末尾は +00:00 と書いてあるが実際は JST） */
export var toWorkTime = (unixSeconds) => new Date((unixSeconds + 9 * 3600) * 1e3).toISOString().slice(0, 19)
export var jstDay = (unixSeconds) => toWorkTime(unixSeconds).slice(0, 10)
var previousDay = (day) => new Date(Date.parse(`${day}T00:00:00Z`) - 86400e3).toISOString().slice(0, 10)

// 定期処理が見た時刻は UNIX 秒で持つ（時刻の形の文字列は、読むときに形が変わる）
export var fromWorkTime = (time) => Math.floor(Date.parse(`${String(time).slice(0, 19).replace(" ", "T")}Z`) / 1e3) - 9 * 3600
var getWatermark = async (db) => {
  const row = await db.queryOne("SELECT value FROM daily_post_bonus_state WHERE key = 'watermark'")
  return row ? Number(row.value) : null
}
var setWatermark = (db, unixSeconds) =>
  db.execute(
    "INSERT INTO daily_post_bonus_state(key, value) VALUES ('watermark', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    [String(unixSeconds)]
  )

var coreAll = async (core, sql, ...params) => (await core.prepare(sql).bind(...params).all()).results ?? []

/** 期間内の対象の投稿（公開のまま・削除されていない・非表示になっていない）を古い順に */
var fetchCandidateWorks = (core, afterTime, untilTime, limit) =>
  coreAll(
    core,
    `SELECT id, userId AS user_id, time, image_hash_sha256 AS hash
       FROM works
      WHERE time > ?1 AND time <= ?2
        AND is_deleted = 0 AND adminViewMode = 0 AND viewMode = 0
      ORDER BY time ASC, id ASC LIMIT ?3`,
    afterTime,
    untilTime,
    limit
  )

/** 同じ人が前に出した画像と同じものか */
var isDuplicateImage = async (core, work) => {
  if (!work.hash) return false
  const row = await core
    .prepare("SELECT 1 AS hit FROM works WHERE userId = ?1 AND image_hash_sha256 = ?2 AND id < ?3 LIMIT 1")
    .bind(Number(work.user_id), work.hash, Number(work.id))
    .first()
  return row !== null && row !== undefined
}

/** この日にすでに受け取った人で、この人と同じ IP を使っている人の数（同じ IP の人がたくさん受け取るのを止める） */
var countSharedIpRecipients = async (db, core, userId, day) => {
  if (!core) return 0
  const ips = (await coreAll(core, "SELECT ip FROM ip_bindings WHERE user_id = ?1", Number(userId))).map((row) => String(row.ip))
  if (ips.length === 0) return 0
  const others = await coreAll(
    core,
    "SELECT DISTINCT user_id FROM ip_bindings WHERE ip IN (SELECT value FROM json_each(?1)) AND user_id <> ?2 LIMIT 200",
    JSON.stringify(ips),
    Number(userId)
  )
  if (others.length === 0) return 0
  const row = await db.queryOne(
    "SELECT count(*) AS count FROM daily_post_bonus_days WHERE day = $1 AND user_id IN (SELECT value FROM json_each($2))",
    [day, JSON.stringify(others.map((r) => String(r.user_id)))]
  )
  return Number(row?.count ?? 0)
}

var grantCoins = async (db, props) => {
  const now = getNow()
  await applyCoinDelta({
    db,
    userId: String(props.userId),
    freeDelta: props.amount,
    premiumDelta: 0,
    kind: "GRANT",
    reason: props.reason,
    source: props.source,
    expiresAt: now + DAILY_POST_BONUS_COIN_TTL_SECONDS
  })
  await db.execute(
    `INSERT INTO coin_pending_events(user_id, kind, message, free_coins, premium_coins, created_at)
     VALUES ($1, 'GRANT', $2, $3, 0, $4)`,
    [String(props.userId), `📮 ${props.reason}: フリーコイン${props.amount}枚が付与されました（7日間有効）。`, props.amount, now]
  )
}

/**
 * ひとつの投稿にボーナスを付ける（その人のその日の分がまだのときだけ）。付けたら true
 * 先に（user_id, day）の行を作って 1 日 1 回に絞り、コインの付与に失敗したら行を消して次の回にもう一度試す
 */
export var grantDailyPostBonus = async (props) => {
  const { db, work, day } = props
  const userId = String(work.user_id)
  const now = props.now ?? getNow()
  const previous = await db.queryOne("SELECT streak FROM daily_post_bonus_days WHERE user_id = $1 AND day = $2", [userId, previousDay(day)])
  const streak = Number(previous?.streak ?? 0) + 1
  const streakBonus = streak % DAILY_POST_BONUS.streakDays === 0 ? DAILY_POST_BONUS.streakBonusCoins : 0
  const claimed = await db.executeResult(
    `INSERT INTO daily_post_bonus_days(user_id, day, work_id, coins, streak, streak_bonus_coins, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (user_id, day) DO NOTHING`,
    [userId, day, Number(work.id), DAILY_POST_BONUS.coins, streak, streakBonus, now]
  )
  if (claimed.rowCount === 0) return false
  try {
    await grantCoins(db, { userId, amount: DAILY_POST_BONUS.coins, reason: "投稿ボーナス", source: `daily_post_bonus:${userId}:${day}` })
    if (streakBonus > 0) {
      await grantCoins(db, {
        userId,
        amount: streakBonus,
        reason: `投稿ボーナス（${DAILY_POST_BONUS.streakDays}日連続）`,
        source: `daily_post_bonus_streak:${userId}:${day}`
      })
    }
  } catch (error) {
    await db.execute("DELETE FROM daily_post_bonus_days WHERE user_id = $1 AND day = $2", [userId, day])
    throw error
  }
  console.log(JSON.stringify({ event: "daily_post_bonus.granted", userId, day, workId: Number(work.id), streak, streakBonus }))
  return true
}

/**
 * 5 分ごとの定期処理。前回見た時刻のあとに出た投稿のうち、投稿から 1 時間たったものを古い順に見て、ボーナスを付ける
 * 初回は「いまから 1 時間前」から始める（止めている間・導入前の投稿にはさかのぼって付けない）。定期処理が止まっていた間の投稿は、再開した回でまとめて見る
 */
export var runDailyPostBonusJob = async (props) => {
  const { db, core, env } = props
  const empty = { checked: 0, granted: 0, skipped: 0 }
  if (!core) return empty
  const now = props.now ?? getNow()
  const untilAt = now - DAILY_POST_BONUS_HOLD_SECONDS
  const until = toWorkTime(untilAt)
  // 止めている間は時刻だけ進める（再開しても、止めている間の投稿にはさかのぼって付けない）
  if (!isDailyPostBonusEnabled(env)) {
    await setWatermark(db, untilAt)
    return empty
  }
  const afterAt = (await getWatermark(db)) ?? untilAt
  if (afterAt >= untilAt) {
    await setWatermark(db, untilAt)
    return empty
  }
  const after = toWorkTime(afterAt)
  const works = await fetchCandidateWorks(core, after, until, BATCH_LIMIT)
  let granted = 0
  let skipped = 0
  for (const work of works) {
    const day = String(work.time).slice(0, 10)
    const userId = String(work.user_id)
    if (await db.queryOne("SELECT 1 AS hit FROM daily_post_bonus_days WHERE user_id = $1 AND day = $2", [userId, day])) continue
    const skip = async (reason) => {
      skipped += 1
      await db.execute("INSERT INTO daily_post_bonus_skips(user_id, day, work_id, reason, created_at) VALUES ($1, $2, $3, $4, $5)", [userId, day, Number(work.id), reason, now])
      console.log(JSON.stringify({ event: "daily_post_bonus.skipped", reason, userId, day, workId: Number(work.id) }))
    }
    if (await isDuplicateImage(core, work)) {
      await skip("duplicate_image")
      continue
    }
    if ((await countSharedIpRecipients(db, core, userId, day)) >= DAILY_POST_BONUS_MAX_USERS_PER_IP) {
      await skip("shared_ip")
      continue
    }
    try {
      if (await grantDailyPostBonus({ db, work, day, now })) granted += 1
    } catch (error) {
      // 付けられなかったら、ここで止めて次の回にもう一度（時刻はこの投稿の手前までしか進めない）
      console.error("[daily-post-bonus] failed to grant", { workId: work.id, message: error instanceof Error ? error.message : String(error) })
      await setWatermark(db, previousTime(works, work, afterAt))
      return { checked: works.length, granted, skipped, failed: true }
    }
  }
  await setWatermark(db, works.length === BATCH_LIMIT ? fromWorkTime(works[works.length - 1].time) : untilAt)
  return { checked: works.length, granted, skipped }
}

// 同じ時刻の投稿が複数あっても取りこぼさないよう、失敗した投稿のひとつ前の時刻まで戻す
var previousTime = (works, failed, fallback) => {
  const index = works.indexOf(failed)
  for (let i = index - 1; i >= 0; i -= 1) {
    if (String(works[i].time) < String(failed.time)) return fromWorkTime(works[i].time)
  }
  return fallback
}

/** 画面に出す内容: 今日の達成・連続日数・次の 7 日連続まで */
export var getDailyPostBonusStatus = async (props) => {
  const { db, core, env } = props
  const userId = String(props.userId)
  const now = props.now ?? getNow()
  const today = jstDay(now)
  const [todayRow, yesterdayRow, lastRow] = await Promise.all([
    db.queryOne("SELECT streak, coins, streak_bonus_coins FROM daily_post_bonus_days WHERE user_id = $1 AND day = $2", [userId, today]),
    db.queryOne("SELECT streak FROM daily_post_bonus_days WHERE user_id = $1 AND day = $2", [userId, previousDay(today)]),
    db.queryOne("SELECT count(*) AS total FROM daily_post_bonus_days WHERE user_id = $1", [userId])
  ])
  let postedToday = todayRow !== null && todayRow !== undefined
  if (!postedToday && core) {
    const row = await core
      .prepare("SELECT 1 AS hit FROM works WHERE userId = ?1 AND time >= ?2 AND time <= ?3 AND is_deleted = 0 AND adminViewMode = 0 AND viewMode = 0 LIMIT 1")
      .bind(Number(userId), `${today}T00:00:00`, toWorkTime(now))
      .first()
    postedToday = row !== null && row !== undefined
  }
  // 今日の分がまだなら、昨日までの連続日数（今日中に付けば続く）を出す
  const streak = Number(todayRow?.streak ?? yesterdayRow?.streak ?? 0)
  const achieved = todayRow !== null && todayRow !== undefined
  return {
    enabled: isDailyPostBonusEnabled(env),
    day: today,
    // achieved: 今日のコインを受け取った / pending: 今日投稿したが、1 時間後の確認待ち / none: まだ投稿していない
    state: achieved ? "achieved" : postedToday ? "pending" : "none",
    streak,
    streakDays: DAILY_POST_BONUS.streakDays,
    // 次の 7 日連続のボーナスまであと何日（今日の分を含めて数える）
    daysToStreakBonus: DAILY_POST_BONUS.streakDays - (streak % DAILY_POST_BONUS.streakDays),
    coins: DAILY_POST_BONUS.coins,
    streakBonusCoins: DAILY_POST_BONUS.streakBonusCoins,
    coinTtlDays: DAILY_POST_BONUS_COIN_TTL_SECONDS / 86400,
    holdMinutes: DAILY_POST_BONUS_HOLD_SECONDS / 60,
    totalDays: Number(lastRow?.total ?? 0)
  }
}

/** 運営用: 期間内の付与数・コインの合計・付けなかった件数 */
export var getDailyPostBonusStats = async (db, sinceDay) => {
  const [totals, perDay, skips] = await Promise.all([
    db.queryOne(
      `SELECT count(*) AS grants, count(DISTINCT user_id) AS users,
              coalesce(sum(coins + streak_bonus_coins), 0) AS coins,
              count(*) FILTER (WHERE streak_bonus_coins > 0) AS streak_bonuses
         FROM daily_post_bonus_days WHERE day >= $1`,
      [sinceDay]
    ),
    db.query("SELECT day, count(*) AS grants, sum(coins + streak_bonus_coins) AS coins FROM daily_post_bonus_days WHERE day >= $1 GROUP BY day ORDER BY day", [sinceDay]),
    db.query("SELECT reason, count(*) AS count FROM daily_post_bonus_skips WHERE day >= $1 GROUP BY reason", [sinceDay])
  ])
  return { totals, perDay, skips }
}

/**
 * 本番に入れる前の見込み: 期間内の投稿から「対象になる人」と付与量を数える（何も付けない・書かない）
 * 連続は期間内だけで数えるので、7 日連続のボーナスは期間が 7 日以上のときの目安
 */
export var estimateDailyPostBonus = async (props) => {
  const { core } = props
  const now = props.now ?? getNow()
  const days = Math.min(Math.max(props.days ?? 1, 1), 14)
  const since = `${jstDay(now - (days - 1) * 86400)}T00:00:00`
  const until = toWorkTime(now - DAILY_POST_BONUS_HOLD_SECONDS)
  const rows = await coreAll(
    core,
    `SELECT substr(time, 1, 10) AS day, userId AS user_id, min(id) AS first_work
       FROM works
      WHERE time >= ?1 AND time <= ?2 AND is_deleted = 0 AND adminViewMode = 0 AND viewMode = 0
      GROUP BY substr(time, 1, 10), userId`,
    since,
    until
  )
  const byDay = new Map()
  const byUser = new Map()
  for (const row of rows) {
    byDay.set(row.day, (byDay.get(row.day) ?? 0) + 1)
    const list = byUser.get(String(row.user_id)) ?? new Set()
    list.add(row.day)
    byUser.set(String(row.user_id), list)
  }
  const perDay = [...byDay.entries()].sort().map(([day, users]) => ({ day, users, coins: users * DAILY_POST_BONUS.coins }))
  const totalCoins = perDay.reduce((sum, row) => sum + row.coins, 0)
  return {
    days,
    since,
    perDay,
    users: byUser.size,
    averageUsersPerDay: perDay.length > 0 ? Math.round(rows.length / perDay.length) : 0,
    averageCoinsPerDay: perDay.length > 0 ? Math.round(totalCoins / perDay.length) : 0,
    // 7 日連続のボーナスは、毎日投稿する人（期間が 7 日のとき全日投稿した人）の数 × 150 が 7 日ごとに出る
    streakBonusCoinsPerWeekPerFullStreakUser: DAILY_POST_BONUS.streakBonusCoins
  }
}
