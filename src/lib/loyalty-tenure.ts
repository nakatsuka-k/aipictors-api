// 継続特典: 有料プランを使った期間（累計）に応じて特典を増やす。期間と特典はプランごとに分ける
//
// - 数え方: 毎日 00:00 JST のジョブ（runDailyCoinJob の前）で、有料プラン（お試し中を除く）の人の日数を 1 日 1 回足す。
//   active_days = ライト以上の日数（有料の全日数）、standard_days = スタンダード以上の日数、premium_days = プレミアムの日数。
//   上のプランの日は下のプランの日数にも数える。30 日ごとに「◯か月目」が 1 つ進む。解約しても 0 に戻さない（累計）。
// - 特典: ライト・スタンダード・プレミアムでそれぞれの段（LOYALTY_LADDERS）。複数の段に届いている人は、いちばん良い特典が効く
//   （コインの上乗せは一番高い率、保護の追加は一番多い数）。ヘッダー枠は 2・12・24・36 か月目（どのプランの日数でも）。
// - 2026-12-09 に過去の契約から日数を入れた（backfillTenure）。

type Db = {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>
  queryOne<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T | null>
  execute(text: string, params?: unknown[]): Promise<void>
}

type CoreDb = {
  prepare(sql: string): { bind(...values: unknown[]): { run(): Promise<unknown> } }
  batch(statements: unknown[]): Promise<unknown>
}

export type LoyaltyPlan = "LITE" | "STANDARD" | "PREMIUM"

export const LOYALTY_PLANS: LoyaltyPlan[] = ["LITE", "STANDARD", "PREMIUM"]
export const LOYALTY_DAYS_PER_MONTH = 30
export const LOYALTY_RESET_GRACE_SECONDS = 3 * 24 * 3600

/** ヘッダー枠（ガチャ・交換には入っていない枠。aipictors の scripts/header-frames の loyalty-*）。どのプランの日数でも同じ月で付く */
export const LOYALTY_HEADER_FRAMES: Record<number, string> = {
  2: "header:loyalty-laurel",
  12: "header:loyalty-crown",
  24: "header:loyalty-star",
  36: "header:loyalty-rainbow",
}

export type LoyaltyStep = { months: number; coinBonusRate: number; protectBonus: number }

/** プランごとの段（months 以上で効く。各段の値はその段までの合計。コインは上限 +10%、ライトは +5%） */
export const LOYALTY_LADDERS: Record<LoyaltyPlan, LoyaltyStep[]> = {
  LITE: [
    { months: 2, coinBonusRate: 0, protectBonus: 0 },
    { months: 3, coinBonusRate: 0, protectBonus: 30 },
    { months: 6, coinBonusRate: 0.05, protectBonus: 30 },
    { months: 12, coinBonusRate: 0.05, protectBonus: 30 },
    { months: 18, coinBonusRate: 0.05, protectBonus: 50 },
    { months: 24, coinBonusRate: 0.05, protectBonus: 50 },
    { months: 36, coinBonusRate: 0.05, protectBonus: 80 },
  ],
  STANDARD: [
    { months: 2, coinBonusRate: 0.05, protectBonus: 0 },
    { months: 3, coinBonusRate: 0.05, protectBonus: 50 },
    { months: 6, coinBonusRate: 0.1, protectBonus: 50 },
    { months: 12, coinBonusRate: 0.1, protectBonus: 50 },
    { months: 18, coinBonusRate: 0.1, protectBonus: 100 },
    { months: 24, coinBonusRate: 0.1, protectBonus: 100 },
    { months: 36, coinBonusRate: 0.1, protectBonus: 150 },
  ],
  PREMIUM: [
    { months: 2, coinBonusRate: 0.05, protectBonus: 0 },
    { months: 3, coinBonusRate: 0.1, protectBonus: 100 },
    { months: 6, coinBonusRate: 0.1, protectBonus: 150 },
    { months: 12, coinBonusRate: 0.1, protectBonus: 200 },
    { months: 18, coinBonusRate: 0.1, protectBonus: 250 },
    { months: 24, coinBonusRate: 0.1, protectBonus: 250 },
    { months: 36, coinBonusRate: 0.1, protectBonus: 300 },
  ],
}

export const toLoyaltyMonths = (days: number) => (days <= 0 ? 0 : Math.floor((days - 1) / LOYALTY_DAYS_PER_MONTH) + 1)

export type LoyaltyDays = { LITE: number; STANDARD: number; PREMIUM: number }

const stepAt = (plan: LoyaltyPlan, months: number) =>
  [...LOYALTY_LADDERS[plan]].reverse().find((s) => months >= s.months) ?? null

/** いちばん良い特典（複数の段に届いていれば上の特典が優先） */
export const toLoyaltyPerks = (days: LoyaltyDays) => {
  let coinBonusRate = 0
  let protectBonus = 0
  for (const plan of LOYALTY_PLANS) {
    const step = stepAt(plan, toLoyaltyMonths(days[plan]))
    if (!step) continue
    coinBonusRate = Math.max(coinBonusRate, step.coinBonusRate)
    protectBonus = Math.max(protectBonus, step.protectBonus)
  }
  return { coinBonusRate, protectBonus }
}

/** 毎日のコインに継続特典を足した量 */
export const withLoyaltyCoinBonus = (base: number, rate: number) => base + Math.floor(base * rate)

type LoyaltyRow = {
  active_days?: unknown
  standard_days?: unknown
  premium_days?: unknown
  started_at?: unknown
  notified_months?: unknown
}

export const toLoyaltyDays = (row: LoyaltyRow | null): LoyaltyDays => ({
  LITE: Number(row?.active_days ?? 0),
  STANDARD: Number(row?.standard_days ?? 0),
  PREMIUM: Number(row?.premium_days ?? 0),
})

/** 画面に出す継続の状態。currentPlan は今のプラン（次の特典はそのプランの段で出す） */
export const toLoyaltyStatus = (row: LoyaltyRow | null, currentPlan: LoyaltyPlan | null = null) => {
  const days = toLoyaltyDays(row)
  const perks = toLoyaltyPerks(days)
  const ladders = Object.fromEntries(
    LOYALTY_PLANS.map((plan) => {
      const months = toLoyaltyMonths(days[plan])
      const next = LOYALTY_LADDERS[plan].find((s) => s.months > months) ?? null
      return [
        plan,
        {
          days: days[plan],
          months,
          next: next === null ? null : { months: next.months, daysLeft: (next.months - 1) * LOYALTY_DAYS_PER_MONTH + 1 - days[plan] },
        },
      ]
    }),
  ) as Record<LoyaltyPlan, { days: number; months: number; next: { months: number; daysLeft: number } | null }>
  const plan: LoyaltyPlan = currentPlan ?? "LITE"
  const nextBadges = Object.fromEntries(
    BADGE_SERIES.map((series) => {
      const d = days[series.plan]
      const next = PLAN_TENURE_BADGE_DAYS.find((x) => x > d) ?? null
      return [series.plan, next === null ? null : { days: next, daysLeft: next - d }]
    }),
  )
  return {
    // 互換: ライト以上の累計（全日数）
    activeDays: days.LITE,
    months: toLoyaltyMonths(days.LITE),
    startedAt: row?.started_at == null ? null : Number(row.started_at),
    currentPlan,
    coinBonusRate: perks.coinBonusRate,
    protectBonus: perks.protectBonus,
    frameGranted: Number(row?.notified_months ?? 0) >= 2,
    bestDays: days.LITE,
    ladders,
    // 今のプランの段で次の特典
    planDays: days[plan],
    planMonths: ladders[plan].months,
    next: ladders[plan].next,
    nextBadge: nextBadges.LITE ?? null,
    nextBadges,
  }
}

export const getLoyaltyRow = (db: Db, userId: string) =>
  db.queryOne<{ active_days: number; standard_days: number; premium_days: number; started_at: number | null; notified_months: number }>(
    "SELECT active_days, standard_days, premium_days, started_at, notified_months FROM subscription_loyalty WHERE user_id = $1",
    [String(userId)],
  )

/** 何人かの毎日のコインの上乗せ率をまとめて読む（毎日のコインの付与で使う） */
export const getLoyaltyCoinRatesByUser = async (db: Db, userIds: string[]) => {
  const map = new Map<string, number>()
  if (userIds.length === 0) return map
  const rows = await db.query<{ user_id: string; active_days: number; standard_days: number; premium_days: number }>(
    `SELECT user_id, active_days, standard_days, premium_days FROM subscription_loyalty
      WHERE user_id IN (SELECT value FROM json_each($1)) AND active_days > 0`,
    [JSON.stringify(userIds.map(String))],
  )
  for (const r of rows) map.set(String(r.user_id), toLoyaltyPerks(toLoyaltyDays(r)).coinBonusRate)
  return map
}

// 今、有料プラン（お試し中・動作確認用を除く）の人と、そのいちばん上のプラン。更新日の決済待ち（36 時間）は続いている扱い
const payingUsersSql = `
  SELECT user_id, max(CASE type WHEN 'PREMIUM' THEN 3 WHEN 'STANDARD' THEN 2 ELSE 1 END) AS rank FROM subscriptions
   WHERE is_disabled = FALSE
     AND status NOT IN ('canceled', 'trialing')
     AND type IN ('LITE', 'STANDARD', 'PREMIUM')
     AND stripe_subscription_id NOT LIKE 'manual_demo_%'
     AND (current_period_end > $1 OR (status <> 'cancellation_requested' AND current_period_end + 129600 > $1))
   GROUP BY user_id`

const PLAN_NAME_JA: Record<LoyaltyPlan, string> = { LITE: "ライト", STANDARD: "スタンダード", PREMIUM: "プレミアム" }

/** 新しく届いた段（お知らせ用） */
export type LoyaltyReached = { plan: LoyaltyPlan; months: number }

/**
 * 1 日 1 回: 有料プランの人の日数を足し、段に届いた人へヘッダー枠とお知らせ、日数を aipictors-core へ写す（同じ日には 1 回だけ足す）
 */
export const runLoyaltyJob = async (props: {
  db: Db
  core: CoreDb | null
  now: number
  today: string
  /** 段に届いた人へのお知らせ（メール）。送れたら true */
  notify?: (input: { userId: string; reached: LoyaltyReached[]; days: LoyaltyDays }) => Promise<boolean>
}) => {
  const { db, now, today } = props
  // 新しい人の行を作り（0 日）、今日まだ数えていない人に 1 日足す（今のプランの順位でスタンダード・プレミアムの日数も）
  await db.execute(
    `INSERT INTO subscription_loyalty(user_id, active_days, standard_days, premium_days, started_at, updated_at)
       SELECT user_id, 0, 0, 0, $1, $1 FROM (${payingUsersSql}) WHERE true
     ON CONFLICT (user_id) DO NOTHING`,
    [now],
  )
  await db.execute(
    `UPDATE subscription_loyalty SET
       active_days = active_days + 1,
       standard_days = standard_days + (SELECT CASE WHEN p.rank >= 2 THEN 1 ELSE 0 END FROM (${payingUsersSql}) AS p WHERE p.user_id = subscription_loyalty.user_id),
       premium_days = premium_days + (SELECT CASE WHEN p.rank >= 3 THEN 1 ELSE 0 END FROM (${payingUsersSql}) AS p WHERE p.user_id = subscription_loyalty.user_id),
       best_days = max(best_days, active_days + 1),
       started_at = coalesce(started_at, $1),
       last_counted_day = $2,
       last_seen_at = $1,
       updated_at = $1
     WHERE user_id IN (SELECT user_id FROM (${payingUsersSql}))
       AND coalesce(last_counted_day, '') <> $2`,
    [now, today],
  )

  // 段に届いた人へ特典（ヘッダー枠）とお知らせ（1 段 1 回）。今日プランがある人だけ
  const reachedRows = await db.query<{
    user_id: string
    active_days: number
    standard_days: number
    premium_days: number
    notified_months: number
    notified_standard: number
    notified_premium: number
  }>(
    `SELECT user_id, active_days, standard_days, premium_days, notified_months, notified_standard, notified_premium
       FROM subscription_loyalty
      WHERE last_counted_day = $1 AND active_days > $2
        AND (notified_months < 36 OR notified_standard < 36 OR notified_premium < 36) LIMIT 2000`,
    [today, LOYALTY_DAYS_PER_MONTH],
  )
  let milestonesReached = 0
  let framesGranted = 0
  let mailsSent = 0
  // 1 回の実行でお知らせを送るのは 80 人まで（Workers の外部への呼び出しの上限。残りは 00:30 と翌日の回）
  let processed = 0
  for (const r of reachedRows) {
    if (processed >= 80) break
    const days = toLoyaltyDays(r)
    const notified: LoyaltyDays = {
      LITE: Number(r.notified_months ?? 0),
      STANDARD: Number(r.notified_standard ?? 0),
      PREMIUM: Number(r.notified_premium ?? 0),
    }
    const reached: LoyaltyReached[] = []
    for (const plan of LOYALTY_PLANS) {
      const months = toLoyaltyMonths(days[plan])
      for (const s of LOYALTY_LADDERS[plan]) {
        if (s.months <= months && s.months > notified[plan]) reached.push({ plan, months: s.months })
      }
    }
    if (reached.length === 0) continue
    const userId = Number(r.user_id)
    const frames = reached
      .filter((x) => x.plan === "LITE")
      .map((x) => LOYALTY_HEADER_FRAMES[x.months])
      .filter(Boolean)
    if (frames.length > 0) {
      if (!props.core || !Number.isFinite(userId)) continue
      const at = new Date(now * 1000).toISOString()
      await props.core.batch(
        frames.map((prizeId) =>
          props
            .core!.prepare(
              `INSERT INTO gacha_user_items(user_id, prize_id, count, first_source, created_at, updated_at)
               VALUES (?1, ?2, 1, 'LOYALTY', ?3, ?3) ON CONFLICT(user_id, prize_id) DO NOTHING`,
            )
            .bind(userId, prizeId, at),
        ),
      )
      framesGranted += frames.length
    }
    processed++
    const top = (plan: LoyaltyPlan) => Math.max(notified[plan], ...reached.filter((x) => x.plan === plan).map((x) => x.months))
    await db.execute(
      `UPDATE subscription_loyalty SET notified_months = $1, notified_standard = $2, notified_premium = $3, updated_at = $4 WHERE user_id = $5`,
      [top("LITE"), top("STANDARD"), top("PREMIUM"), now, r.user_id],
    )
    milestonesReached++
    if (props.notify) {
      const ok = await props.notify({ userId: String(r.user_id), reached, days }).catch(() => false)
      if (ok) mailsSent++
    }
  }
  // 今日数えた人の日数を aipictors-core に写し、継続の実績バッジを記録する
  const countedRows = await db.query<{ user_id: string; active_days: number; standard_days: number; premium_days: number }>(
    "SELECT user_id, active_days, standard_days, premium_days FROM subscription_loyalty WHERE last_counted_day = $1",
    [today],
  )
  await syncTenureToCore(props.core, countedRows, now).catch((error) => {
    console.log(JSON.stringify({ event: "loyalty.core_sync_failed", message: String(error?.message ?? error) }))
  })
  return { counted: countedRows.length, milestonesReached, framesGranted, mailsSent }
}

/** お知らせの文に使う（「スタンダード 6か月目」など） */
export const toReachedLabelJa = (x: LoyaltyReached) => `${PLAN_NAME_JA[x.plan]}${x.months}か月目`

/* ------------------------------------------------------------------ */
/* 継続の実績バッジと、過去の契約からの計算                                  */
/* ------------------------------------------------------------------ */

/** 継続の実績の日数（aipictors-system の achievement-catalog.ts の plan-tenure・standard-tenure・premium-tenure と同じ） */
export const PLAN_TENURE_BADGE_DAYS = [30, 90, 180, 365, 730, 1095, 1460, 1825]

/** バッジのシリーズ（キーは <prefix>-<日数>）。plan-tenure はどのプランでも（ライト以上） */
export const BADGE_SERIES: { plan: LoyaltyPlan; prefix: string }[] = [
  { plan: "LITE", prefix: "plan-tenure" },
  { plan: "STANDARD", prefix: "standard-tenure" },
  { plan: "PREMIUM", prefix: "premium-tenure" },
]

/** 実績の報酬（aipictors-system の ACHIEVEMENT_TIER_REWARD_COINS と、段の tier に合わせる） */
export const PLAN_TENURE_BADGE_REWARD: Record<number, number> = { 30: 10, 90: 20, 180: 30, 365: 50, 730: 100, 1095: 300, 1460: 300, 1825: 300 }

const DAY = 86400

type HistoryRow = {
  user_id: string
  type: string
  created_at: number
  current_period_end: number
  trial_end: number | null
  status: string
  stripe_subscription_id: string | null
}

const RANK: Record<string, number> = { LITE: 1, STANDARD: 2, PREMIUM: 3 }

/** 区間をつないで（3 日以内の切れ目はつながる）合計の日数 */
const totalDaysOf = (list: Array<[number, number]>) => {
  if (list.length === 0) return 0
  list.sort((a, b) => a[0] - b[0])
  const merged: Array<[number, number]> = []
  for (const [s, e] of list) {
    const last = merged[merged.length - 1]
    if (last && s <= last[1] + LOYALTY_RESET_GRACE_SECONDS) last[1] = Math.max(last[1], e)
    else merged.push([s, e])
  }
  return merged.reduce((sum, [s, e]) => sum + Math.max(1, Math.round((e - s) / DAY)), 0)
}

/**
 * 契約の履歴から、人ごとのプラン別の累計日数を出す。
 * 1 つの契約は（お試しの後の）支払いが始まった時から、最後に払った期間の終わりまで。プランは契約の今のプランで数える
 */
export const computeTenureFromHistory = (rows: HistoryRow[], now: number) => {
  const byUser = new Map<string, Array<{ rank: number; s: number; e: number }>>()
  for (const r of rows) {
    if (String(r.stripe_subscription_id ?? "").startsWith("manual_demo_")) continue
    const rank = RANK[r.type] ?? 0
    if (rank === 0) continue
    const start = r.trial_end && r.trial_end > r.created_at ? r.trial_end : r.created_at
    const end = Math.min(Number(r.current_period_end), now)
    if (!(end > start)) continue
    const list = byUser.get(String(r.user_id)) ?? []
    list.push({ rank, s: Number(start), e: end })
    byUser.set(String(r.user_id), list)
  }
  const result = new Map<string, LoyaltyDays>()
  for (const [userId, list] of byUser) {
    const pick = (minRank: number) => list.filter((x) => x.rank >= minRank).map((x) => [x.s, x.e] as [number, number])
    result.set(userId, { LITE: totalDaysOf(pick(1)), STANDARD: totalDaysOf(pick(2)), PREMIUM: totalDaysOf(pick(3)) })
  }
  return result
}

/** aipictors-core に日数を写し、届いた継続の実績を記録する（報酬のコインは実績の画面で受け取る） */
export const syncTenureToCore = async (
  core: CoreDb | null,
  rows: Array<{ user_id: string; active_days: number; standard_days: number; premium_days: number }>,
  now: number,
) => {
  if (!core) return { synced: 0 }
  const valid = rows
    .map((r) => ({ u: Number(r.user_id), b: Number(r.active_days ?? 0), s: Number(r.standard_days ?? 0), p: Number(r.premium_days ?? 0) }))
    .filter((r) => Number.isFinite(r.u) && r.u > 0 && r.b > 0)
  const at = new Date(now * 1000).toISOString()
  // 実績の時刻は aipictors-system と同じ「日本時間をそのまま」の書き方
  const unlockedAt = new Date((now + 9 * 3600) * 1000).toISOString().replace("Z", "+00:00")
  const badges = JSON.stringify(
    BADGE_SERIES.flatMap((series) =>
      PLAN_TENURE_BADGE_DAYS.map((d) => ({ d, f: series.plan === "LITE" ? "b" : series.plan === "STANDARD" ? "s" : "p", k: `${series.prefix}-${d}`, c: PLAN_TENURE_BADGE_REWARD[d] })),
    ),
  )
  for (let i = 0; i < valid.length; i += 150) {
    const part = JSON.stringify(valid.slice(i, i + 150))
    await core.batch([
      core
        .prepare(
          `INSERT INTO plan_tenure(user_id, best_days, current_days, standard_days, premium_days, updated_at)
           SELECT json_extract(value, '$.u'), json_extract(value, '$.b'), json_extract(value, '$.b'),
                  json_extract(value, '$.s'), json_extract(value, '$.p'), ?2 FROM json_each(?1) WHERE true
           ON CONFLICT(user_id) DO UPDATE SET best_days = max(plan_tenure.best_days, excluded.best_days),
             current_days = excluded.current_days,
             standard_days = max(plan_tenure.standard_days, excluded.standard_days),
             premium_days = max(plan_tenure.premium_days, excluded.premium_days),
             updated_at = excluded.updated_at`,
        )
        .bind(part, at),
      core
        .prepare(
          `INSERT INTO user_achievement_unlocks(user_id, achievement_key, unlocked_at, reward_coins, reward_status, is_initial_sync)
           SELECT json_extract(u.value, '$.u'), json_extract(b.value, '$.k'), ?2, json_extract(b.value, '$.c'), 'PENDING', 0
             FROM json_each(?1) AS u, json_each(?3) AS b
            WHERE json_extract(u.value, '$.' || json_extract(b.value, '$.f')) >= json_extract(b.value, '$.d')
           ON CONFLICT(user_id, achievement_key) DO NOTHING`,
        )
        .bind(part, unlockedAt, badges),
    ])
  }
  return { synced: valid.length }
}

/**
 * 過去の契約からプラン別の累計日数を入れる（運営が呼ぶ。何度呼んでも、今より短くはしない）
 */
export const backfillTenure = async (props: { db: Db; core: CoreDb | null; now: number; today: string; dryRun?: boolean }) => {
  const { db, now, today } = props
  const history = await db.query<HistoryRow>(
    `SELECT user_id, type, created_at, current_period_end, trial_end, status, stripe_subscription_id FROM subscriptions
      WHERE type IN ('LITE', 'STANDARD', 'PREMIUM') AND status <> 'trialing'`,
  )
  const tenure = computeTenureFromHistory(history, now)
  const paying = new Map((await db.query<{ user_id: string; rank: number }>(payingUsersSql, [now])).map((r) => [String(r.user_id), Number(r.rank)]))
  const entries = [...tenure].map(([userId, t]) => ({ u: userId, a: t.LITE, s: t.STANDARD, p: t.PREMIUM, n: paying.has(userId) ? 1 : 0 }))
  const perPlan = (plan: LoyaltyPlan, key: "a" | "s" | "p") =>
    Object.fromEntries([2, 3, 6, 12, 18, 24, 36].map((m) => [m, entries.filter((e) => e.n === 1 && toLoyaltyMonths(e[key]) >= m).length]))
  const summary = {
    users: entries.length,
    paying: entries.filter((e) => e.n === 1).length,
    byMonths: { LITE: perPlan("LITE", "a"), STANDARD: perPlan("STANDARD", "s"), PREMIUM: perPlan("PREMIUM", "p") },
    badges: Object.fromEntries(
      BADGE_SERIES.map((series) => {
        const key = series.plan === "LITE" ? "a" : series.plan === "STANDARD" ? "s" : "p"
        return [series.prefix, Object.fromEntries(PLAN_TENURE_BADGE_DAYS.map((d) => [d, entries.filter((e) => e[key] >= d).length]))]
      }),
    ),
  }
  if (props.dryRun) return { dryRun: true, ...summary }
  for (let i = 0; i < entries.length; i += 200) {
    await db.execute(
      `INSERT INTO subscription_loyalty(user_id, active_days, standard_days, premium_days, best_days, started_at, last_counted_day, last_seen_at, updated_at)
         SELECT json_extract(value, '$.u'), json_extract(value, '$.a'), json_extract(value, '$.s'), json_extract(value, '$.p'),
                json_extract(value, '$.a'), $2 - json_extract(value, '$.a') * 86400,
                CASE WHEN json_extract(value, '$.n') = 1 THEN $3 END,
                CASE WHEN json_extract(value, '$.n') = 1 THEN $2 END, $2
           FROM json_each($1) WHERE true
       ON CONFLICT (user_id) DO UPDATE SET
         active_days = max(subscription_loyalty.active_days, excluded.active_days),
         standard_days = max(subscription_loyalty.standard_days, excluded.standard_days),
         premium_days = max(subscription_loyalty.premium_days, excluded.premium_days),
         best_days = max(subscription_loyalty.best_days, excluded.best_days),
         last_counted_day = coalesce(excluded.last_counted_day, subscription_loyalty.last_counted_day),
         updated_at = $2`,
      [JSON.stringify(entries.slice(i, i + 200)), now, today],
    )
  }
  const rows = await db.query<{ user_id: string; active_days: number; standard_days: number; premium_days: number }>(
    "SELECT user_id, active_days, standard_days, premium_days FROM subscription_loyalty WHERE active_days > 0",
  )
  const core = await syncTenureToCore(props.core, rows, now)
  return { ...summary, ...core }
}
