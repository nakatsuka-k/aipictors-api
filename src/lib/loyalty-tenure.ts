// 継続特典: 有料プランを続けた期間に応じて特典を増やす（2026-12-09 に過去の契約から今続いている期間を入れた。backfillTenure）
//
// - 数え方: 毎日 00:00 JST のジョブ（runDailyCoinJob の前）で、有料プラン（お試し中を除く）の人の active_days を 1 日 1 回足す。
//   30 日ごとに「◯か月目」が 1 つ進む（年払いでも同じ数え方になるよう、更新日ではなく日数で数える）。
// - 累計: 解約しても 0 に戻さない（プランが無い日は数えないだけ。また入れば続きから数える）。
// - 特典: 2 か月目 ヘッダー枠「継続の月桂樹」と毎日のコイン +5%、3 か月目 保護できる枚数 +50、6 か月目 コイン +10%、
//   12 か月目 ヘッダー枠「継続の金冠」、18 か月目 保護 +100、24 か月目 ヘッダー枠「継続の星冠」、36 か月目 ヘッダー枠「継続の虹冠」・保護 +150

type Db = {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>
  queryOne<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T | null>
  execute(text: string, params?: unknown[]): Promise<void>
}

type CoreDb = {
  prepare(sql: string): { bind(...values: unknown[]): { run(): Promise<unknown> } }
  batch(statements: unknown[]): Promise<unknown>
}

export const LOYALTY_DAYS_PER_MONTH = 30
export const LOYALTY_RESET_GRACE_SECONDS = 3 * 24 * 3600
export const LOYALTY_PAUSE_GRACE_SECONDS = 20 * 24 * 3600
/** 段階で付けるヘッダー枠（ガチャ・交換には入っていない枠。aipictors の scripts/header-frames の loyalty-*） */
export const LOYALTY_HEADER_FRAMES: Record<number, string> = {
  2: "header:loyalty-laurel",
  12: "header:loyalty-crown",
  24: "header:loyalty-star",
  36: "header:loyalty-rainbow",
}

export type LoyaltyMilestone = { months: number; coinBonusRate: number; protectBonus: number; perk: string }

/** 段階（months 以上で効く。コインの上乗せは一番高い段階の率、保護の追加は足し合わせ） */
export const LOYALTY_MILESTONES: LoyaltyMilestone[] = [
  { months: 2, coinBonusRate: 0.05, protectBonus: 0, perk: "frame" },
  { months: 3, coinBonusRate: 0.05, protectBonus: 50, perk: "protect" },
  { months: 6, coinBonusRate: 0.1, protectBonus: 50, perk: "coins" },
  { months: 12, coinBonusRate: 0.1, protectBonus: 50, perk: "header_frame" },
  { months: 18, coinBonusRate: 0.1, protectBonus: 100, perk: "protect" },
  { months: 24, coinBonusRate: 0.1, protectBonus: 100, perk: "header_frame" },
  { months: 36, coinBonusRate: 0.1, protectBonus: 150, perk: "header_frame" },
]

export const toLoyaltyMonths = (activeDays: number) =>
  activeDays <= 0 ? 0 : Math.floor((activeDays - 1) / LOYALTY_DAYS_PER_MONTH) + 1

const reached = (months: number) => LOYALTY_MILESTONES.filter((m) => months >= m.months)

export const loyaltyCoinBonusRate = (months: number) =>
  reached(months).reduce((rate, m) => Math.max(rate, m.coinBonusRate), 0)

export const loyaltyProtectBonus = (months: number) =>
  reached(months).reduce((bonus, m) => Math.max(bonus, m.protectBonus), 0)

/** 毎日のコインに継続特典を足した量 */
export const withLoyaltyCoinBonus = (base: number, months: number) =>
  base + Math.floor(base * loyaltyCoinBonusRate(months))

/** 画面に出す継続の状態 */
export const toLoyaltyStatus = (row: { active_days?: unknown; started_at?: unknown; notified_months?: unknown; best_days?: unknown } | null) => {
  const activeDays = Number(row?.active_days ?? 0)
  const bestDays = Math.max(activeDays, Number(row?.best_days ?? 0))
  const nextBadge = PLAN_TENURE_BADGE_DAYS.find((d) => d > bestDays) ?? null
  const months = toLoyaltyMonths(activeDays)
  const next = LOYALTY_MILESTONES.find((m) => m.months > months) ?? null
  return {
    activeDays,
    months,
    startedAt: row?.started_at == null ? null : Number(row.started_at),
    coinBonusRate: loyaltyCoinBonusRate(months),
    protectBonus: loyaltyProtectBonus(months),
    frameGranted: Number(row?.notified_months ?? 0) >= 2,
    bestDays,
    nextBadge: nextBadge === null ? null : { days: nextBadge, daysLeft: nextBadge - activeDays },
    next: next === null ? null : { months: next.months, perk: next.perk, daysLeft: (next.months - 1) * LOYALTY_DAYS_PER_MONTH + 1 - activeDays },
  }
}

export const getLoyaltyRow = (db: Db, userId: string) =>
  db.queryOne<{ active_days: number; started_at: number | null; notified_months: number; best_days: number }>(
    "SELECT active_days, started_at, notified_months, best_days FROM subscription_loyalty WHERE user_id = $1",
    [String(userId)],
  )

/** 何人かの「◯か月目」をまとめて読む（毎日のコインの付与で使う） */
export const getLoyaltyMonthsByUser = async (db: Db, userIds: string[]) => {
  const map = new Map<string, number>()
  if (userIds.length === 0) return map
  const rows = await db.query<{ user_id: string; active_days: number }>(
    "SELECT user_id, active_days FROM subscription_loyalty WHERE user_id IN (SELECT value FROM json_each($1)) AND active_days > 0",
    [JSON.stringify(userIds.map(String))],
  )
  for (const r of rows) map.set(String(r.user_id), toLoyaltyMonths(Number(r.active_days)))
  return map
}

// 今、有料プラン（お試し中・動作確認用を除く）の人。更新日の決済待ち（36 時間）は続いている扱い
const payingUsersSql = `
  SELECT DISTINCT user_id FROM subscriptions
   WHERE is_disabled = FALSE
     AND status NOT IN ('canceled', 'trialing')
     AND type IN ('LITE', 'STANDARD', 'PREMIUM')
     AND stripe_subscription_id NOT LIKE 'manual_demo_%'
     AND (current_period_end > $1 OR (status <> 'cancellation_requested' AND current_period_end + 129600 > $1))`

/**
 * 1 日 1 回: 有料プランの人の日数を足し、切れた人を 0 に戻し、2 か月目に届いた人へアイコン枠を付ける（何度実行しても同じ日には 1 回だけ）
 */
export const runLoyaltyJob = async (props: {
  db: Db
  core: CoreDb | null
  now: number
  today: string
  /** 段階に届いた人へのお知らせ（メール）。送れたら true */
  notify?: (input: { userId: string; milestones: number[] }) => Promise<boolean>
}) => {
  const { db, now, today } = props
  // 数える（新しい人は 1 日目、0 に戻っていた人は始め直し）
  await db.execute(
    `INSERT INTO subscription_loyalty(user_id, active_days, started_at, last_counted_day, last_seen_at, updated_at)
       SELECT user_id, 1, $1, $2, $1, $1 FROM (${payingUsersSql}) WHERE true
     ON CONFLICT (user_id) DO UPDATE SET
       active_days = CASE WHEN subscription_loyalty.last_counted_day = $2 THEN subscription_loyalty.active_days
                          ELSE subscription_loyalty.active_days + 1 END,
       started_at = coalesce(subscription_loyalty.started_at, $1),
       best_days = max(subscription_loyalty.best_days, CASE WHEN subscription_loyalty.last_counted_day = $2 THEN subscription_loyalty.active_days
                          ELSE subscription_loyalty.active_days + 1 END),
       last_counted_day = $2,
       last_seen_at = $1,
       updated_at = $1`,
    [now, today],
  )
  // 日数は累計（解約しても 0 に戻さない。プランが無い日は数えないだけ）
  // 段階に届いた人へ特典（2 か月目・12 か月目のヘッダー枠）とお知らせ（1 段階 1 回）。今日プランがある人だけ
  const reachedRows = await db.query<{ user_id: string; active_days: number; notified_months: number }>(
    `SELECT user_id, active_days, notified_months FROM subscription_loyalty
      WHERE active_days > $1 AND notified_months < 36 AND last_counted_day = $2 LIMIT 1000`,
    [LOYALTY_DAYS_PER_MONTH, today],
  )
  let milestonesReached = 0
  let framesGranted = 0
  let mailsSent = 0
  // 1 回の実行で送るお知らせは 80 人まで（Workers の外部への呼び出しの上限。残りは 00:30 と翌日の回）
  let processed = 0
  for (const r of reachedRows) {
    if (processed >= 80) break
    const months = toLoyaltyMonths(Number(r.active_days))
    const fresh = LOYALTY_MILESTONES.filter((m) => m.months <= months && m.months > Number(r.notified_months ?? 0))
    if (fresh.length === 0) continue
    const userId = Number(r.user_id)
    const frames = fresh.map((m) => LOYALTY_HEADER_FRAMES[m.months]).filter(Boolean)
    if (frames.length > 0) {
      if (!props.core || !Number.isFinite(userId)) continue
      const at = new Date(now * 1000).toISOString()
      await props.core.batch(
        frames.map((prizeId) =>
          props.core!
            .prepare(
              `INSERT INTO gacha_user_items(user_id, prize_id, count, first_source, created_at, updated_at)
               VALUES (?1, ?2, 1, 'LOYALTY', ?3, ?3) ON CONFLICT(user_id, prize_id) DO NOTHING`,
            )
            .bind(userId, prizeId, at),
        ),
      )
      framesGranted += frames.length
    }
    processed++
    const top = fresh[fresh.length - 1]
    await db.execute("UPDATE subscription_loyalty SET notified_months = $1, updated_at = $2 WHERE user_id = $3", [top.months, now, r.user_id])
    milestonesReached++
    if (props.notify) {
      const ok = await props.notify({ userId: String(r.user_id), milestones: fresh.map((m) => m.months) }).catch(() => false)
      if (ok) mailsSent++
    }
  }
  // 今日数えた人の日数を aipictors-core に写し、継続の実績バッジを記録する
  const countedRows = await db.query<{ user_id: string; best_days: number; active_days: number }>(
    "SELECT user_id, best_days, active_days FROM subscription_loyalty WHERE last_counted_day = $1",
    [today],
  )
  await syncTenureToCore(props.core, countedRows, now).catch((error) => {
    console.log(JSON.stringify({ event: "loyalty.core_sync_failed", message: String(error?.message ?? error) }))
  })
  return { counted: countedRows.length, milestonesReached, framesGranted, mailsSent }
}

/* ------------------------------------------------------------------ */
/* 継続の実績バッジと、過去の契約からの計算                                  */
/* ------------------------------------------------------------------ */

/** 継続の実績（aipictors-system の achievement-catalog.ts の plan-tenure と同じ日数）。キーは plan-tenure-<日数> */
export const PLAN_TENURE_BADGE_DAYS = [30, 90, 180, 365, 730, 1095, 1460, 1825]

/** 実績の報酬（aipictors-system の ACHIEVEMENT_TIER_REWARD_COINS と、plan-tenure の段の tier に合わせる） */
export const PLAN_TENURE_BADGE_REWARD: Record<number, number> = { 30: 10, 90: 20, 180: 30, 365: 50, 730: 100, 1095: 300, 1460: 300, 1825: 300 }

const DAY = 86400

/**
 * 契約の履歴から、人ごとの「今続いている日数」と「一番長く続いた日数」を出す。
 * 1 つの契約は（お試しの後の）支払いが始まった時から、最後に払った期間の終わりまで。
 * 契約どうしの間が 3 日以内（プランの変更・更新の遅れ）ならつながっているとみなす
 */
export const computeTenureFromHistory = (
  rows: Array<{ user_id: string; created_at: number; current_period_end: number; trial_end: number | null; status: string; stripe_subscription_id: string | null }>,
  now: number,
) => {
  const byUser = new Map<string, Array<[number, number]>>()
  for (const r of rows) {
    if (String(r.stripe_subscription_id ?? "").startsWith("manual_demo_")) continue
    const start = r.trial_end && r.trial_end > r.created_at ? r.trial_end : r.created_at
    const end = Math.min(Number(r.current_period_end), now)
    if (!(end > start)) continue
    const list = byUser.get(String(r.user_id)) ?? []
    list.push([Number(start), end])
    byUser.set(String(r.user_id), list)
  }
  const result = new Map<string, { bestDays: number; currentDays: number; totalDays: number }>()
  for (const [userId, list] of byUser) {
    list.sort((a, b) => a[0] - b[0])
    const merged: Array<[number, number]> = []
    for (const [s, e] of list) {
      const last = merged[merged.length - 1]
      if (last && s <= last[1] + LOYALTY_RESET_GRACE_SECONDS) last[1] = Math.max(last[1], e)
      else merged.push([s, e])
    }
    const days = (s: number, e: number) => Math.max(1, Math.round((e - s) / DAY))
    const bestDays = Math.max(...merged.map(([s, e]) => days(s, e)))
    const last = merged[merged.length - 1]
    const currentDays = last[1] >= now - LOYALTY_RESET_GRACE_SECONDS ? days(last[0], now) : 0
    const totalDays = merged.reduce((sum, [s, e]) => sum + days(s, e), 0)
    result.set(userId, { bestDays, currentDays, totalDays })
  }
  return result
}

/** aipictors-core に日数を写し、届いた継続の実績を記録する（報酬のコインは実績の画面で受け取る） */
export const syncTenureToCore = async (core: CoreDb | null, rows: Array<{ user_id: string; best_days: number; active_days: number }>, now: number) => {
  if (!core) return { synced: 0 }
  const valid = rows
    .map((r) => ({ u: Number(r.user_id), b: Math.max(Number(r.best_days ?? 0), Number(r.active_days ?? 0)), c: Number(r.active_days ?? 0) }))
    .filter((r) => Number.isFinite(r.u) && r.u > 0 && r.b > 0)
  const at = new Date(now * 1000).toISOString()
  // 実績の時刻は aipictors-system と同じ「日本時間をそのまま」の書き方
  const unlockedAt = new Date((now + 9 * 3600) * 1000).toISOString().replace("Z", "+00:00")
  const badges = JSON.stringify(PLAN_TENURE_BADGE_DAYS.map((d) => ({ d, k: `plan-tenure-${d}`, c: PLAN_TENURE_BADGE_REWARD[d] })))
  for (let i = 0; i < valid.length; i += 200) {
    const part = JSON.stringify(valid.slice(i, i + 200))
    await core.batch([
      core
        .prepare(
          `INSERT INTO plan_tenure(user_id, best_days, current_days, updated_at)
           SELECT json_extract(value, '$.u'), json_extract(value, '$.b'), json_extract(value, '$.c'), ?2 FROM json_each(?1) WHERE true
           ON CONFLICT(user_id) DO UPDATE SET best_days = max(plan_tenure.best_days, excluded.best_days),
             current_days = excluded.current_days, updated_at = excluded.updated_at`,
        )
        .bind(part, at),
      core
        .prepare(
          `INSERT INTO user_achievement_unlocks(user_id, achievement_key, unlocked_at, reward_coins, reward_status, is_initial_sync)
           SELECT json_extract(u.value, '$.u'), json_extract(b.value, '$.k'), ?2, json_extract(b.value, '$.c'), 'PENDING', 0
             FROM json_each(?1) AS u, json_each(?3) AS b
            WHERE json_extract(u.value, '$.b') >= json_extract(b.value, '$.d')
           ON CONFLICT(user_id, achievement_key) DO NOTHING`,
        )
        .bind(part, unlockedAt, badges),
    ])
  }
  return { synced: valid.length }
}

/**
 * 過去の契約から日数を入れる（運営が 1 回呼ぶ。何度呼んでも、今より短くはしない）。
 * 今の契約者は今続いている日数を特典の日数に、全員の一番長い日数をバッジに使う
 */
export const backfillTenure = async (props: { db: Db; core: CoreDb | null; now: number; today: string; dryRun?: boolean }) => {
  const { db, now, today } = props
  const history = await db.query<{ user_id: string; created_at: number; current_period_end: number; trial_end: number | null; status: string; stripe_subscription_id: string | null }>(
    `SELECT user_id, created_at, current_period_end, trial_end, status, stripe_subscription_id FROM subscriptions
      WHERE type IN ('LITE', 'STANDARD', 'PREMIUM') AND status <> 'trialing'`,
  )
  const tenure = computeTenureFromHistory(history, now)
  const paying = new Set((await db.query<{ user_id: string }>(payingUsersSql, [now])).map((r) => String(r.user_id)))
  // 継続の日数は累計（これまで有料プランだった日の合計。今プランが無い人も、また入れば続きから数える）
  const entries = [...tenure].map(([userId, t]) => ({
    u: userId,
    a: t.totalDays,
    b: t.totalDays,
    p: paying.has(userId) ? 1 : 0,
  }))
  const summary = {
    users: entries.length,
    paying: entries.filter((e) => e.p === 1).length,
    byMonths: Object.fromEntries([2, 3, 6, 12].map((m) => [m, entries.filter((e) => e.p === 1 && toLoyaltyMonths(e.a) >= m).length])),
    badges: Object.fromEntries(PLAN_TENURE_BADGE_DAYS.map((d) => [d, entries.filter((e) => Math.max(e.a, e.b) >= d).length])),
  }
  if (props.dryRun) return { dryRun: true, ...summary }
  for (let i = 0; i < entries.length; i += 200) {
    await db.execute(
      `INSERT INTO subscription_loyalty(user_id, active_days, best_days, started_at, last_counted_day, last_seen_at, updated_at)
         SELECT json_extract(value, '$.u'), json_extract(value, '$.a'), json_extract(value, '$.b'),
                $2 - json_extract(value, '$.a') * 86400,
                CASE WHEN json_extract(value, '$.p') = 1 THEN $3 END,
                CASE WHEN json_extract(value, '$.p') = 1 THEN $2 END, $2
           FROM json_each($1) WHERE true
       ON CONFLICT (user_id) DO UPDATE SET
         active_days = max(subscription_loyalty.active_days, excluded.active_days),
         best_days = max(subscription_loyalty.best_days, excluded.best_days, excluded.active_days),
         started_at = CASE WHEN excluded.active_days > subscription_loyalty.active_days THEN excluded.started_at ELSE subscription_loyalty.started_at END,
         last_counted_day = coalesce(excluded.last_counted_day, subscription_loyalty.last_counted_day),
         updated_at = $2`,
      [JSON.stringify(entries.slice(i, i + 200)), now, today],
    )
  }
  const rows = await db.query<{ user_id: string; best_days: number; active_days: number }>(
    "SELECT user_id, best_days, active_days FROM subscription_loyalty WHERE best_days > 0 OR active_days > 0",
  )
  const core = await syncTenureToCore(props.core, rows, now)
  return { ...summary, ...core }
}
