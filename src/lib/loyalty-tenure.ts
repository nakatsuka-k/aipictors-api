// 継続特典: 有料プランを続けた期間に応じて特典を増やす（2026-12-09 のアップデートから数える。それより前の期間は数えない）
//
// - 数え方: 毎日 00:00 JST のジョブ（runDailyCoinJob の前）で、有料プラン（お試し中を除く）の人の active_days を 1 日 1 回足す。
//   30 日ごとに「◯か月目」が 1 つ進む（年払いでも同じ数え方になるよう、更新日ではなく日数で数える）。
// - リセット: プランが 3 日以上切れたら 0 に戻す。1 か月休止の間（再開の 20 日後まで）は数えないだけで、0 には戻さない。
// - 特典: 2 か月目 ヘッダー枠「継続の月桂樹」と毎日のコイン +10%、3 か月目 保護できる枚数 +50、
//   6 か月目 毎日のコイン +20%（継続バッジ）、12 か月目 毎日のコイン +30%・ヘッダー枠「継続の金冠」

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
}

export type LoyaltyMilestone = { months: number; coinBonusRate: number; protectBonus: number; perk: string }

/** 段階（months 以上で効く。コインの上乗せは一番高い段階の率、保護の追加は足し合わせ） */
export const LOYALTY_MILESTONES: LoyaltyMilestone[] = [
  { months: 2, coinBonusRate: 0.1, protectBonus: 0, perk: "frame" },
  { months: 3, coinBonusRate: 0.1, protectBonus: 50, perk: "protect" },
  { months: 6, coinBonusRate: 0.2, protectBonus: 50, perk: "badge" },
  { months: 12, coinBonusRate: 0.3, protectBonus: 50, perk: "header_frame" },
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
export const toLoyaltyStatus = (row: { active_days?: unknown; started_at?: unknown; notified_months?: unknown } | null) => {
  const activeDays = Number(row?.active_days ?? 0)
  const months = toLoyaltyMonths(activeDays)
  const next = LOYALTY_MILESTONES.find((m) => m.months > months) ?? null
  return {
    activeDays,
    months,
    startedAt: row?.started_at == null ? null : Number(row.started_at),
    coinBonusRate: loyaltyCoinBonusRate(months),
    protectBonus: loyaltyProtectBonus(months),
    frameGranted: Number(row?.notified_months ?? 0) >= 2,
    next: next === null ? null : { months: next.months, perk: next.perk, daysLeft: (next.months - 1) * LOYALTY_DAYS_PER_MONTH + 1 - activeDays },
  }
}

export const getLoyaltyRow = (db: Db, userId: string) =>
  db.queryOne<{ active_days: number; started_at: number | null; notified_months: number }>(
    "SELECT active_days, started_at, notified_months FROM subscription_loyalty WHERE user_id = $1",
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
       started_at = CASE WHEN subscription_loyalty.active_days = 0 THEN $1 ELSE subscription_loyalty.started_at END,
       last_counted_day = $2,
       last_seen_at = $1,
       updated_at = $1`,
    [now, today],
  )
  // 3 日以上プランが無い人は 0 に戻す（1 か月休止の間は戻さない）
  await db.execute(
    `UPDATE subscription_loyalty SET active_days = 0, started_at = NULL, updated_at = $1
      WHERE active_days > 0 AND last_seen_at < $1 - $2
        AND user_id NOT IN (SELECT user_id FROM subscription_pauses WHERE canceled_at IS NULL AND resumes_at > $1 - $3)`,
    [now, LOYALTY_RESET_GRACE_SECONDS, LOYALTY_PAUSE_GRACE_SECONDS],
  )
  // 段階に届いた人へ特典（2 か月目・12 か月目のヘッダー枠）とお知らせ（1 段階 1 回。リセットしても同じ特典は 2 回付けない）
  const reachedRows = await db.query<{ user_id: string; active_days: number; notified_months: number }>(
    `SELECT user_id, active_days, notified_months FROM subscription_loyalty
      WHERE active_days > $1 AND notified_months < 12 LIMIT 1000`,
    [LOYALTY_DAYS_PER_MONTH],
  )
  let milestonesReached = 0
  let framesGranted = 0
  let mailsSent = 0
  for (const r of reachedRows) {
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
    const top = fresh[fresh.length - 1]
    await db.execute("UPDATE subscription_loyalty SET notified_months = $1, updated_at = $2 WHERE user_id = $3", [top.months, now, r.user_id])
    milestonesReached++
    if (props.notify) {
      const ok = await props.notify({ userId: String(r.user_id), milestones: fresh.map((m) => m.months) }).catch(() => false)
      if (ok) mailsSent++
    }
  }
  const counted = await db.queryOne<{ n: number }>(
    "SELECT count(*) AS n FROM subscription_loyalty WHERE last_counted_day = $1",
    [today],
  )
  return { counted: Number(counted?.n ?? 0), milestonesReached, framesGranted, mailsSent }
}
