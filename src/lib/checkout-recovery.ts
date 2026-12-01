// @ts-nocheck -- 周りのファイルに合わせて型は付けていない
import { getLiteDayTrial } from "./lite-day-trial"
import { getPlanAmount, getPricingSettings } from "./pricing"
import { getTrialEligibility, TRIAL_PASS_TYPE } from "./subscription-trial"
import { getCurrentSubscription } from "./subscriptions"

/**
 * 決済画面（Stripe Checkout）を開いたのに払わずに離れた人への「お手続きの続き」
 * - 決済画面を作ったときに checkout_sessions に 1 行入れ、premium-coins の webhook（checkout.session.completed / expired）で状態を更新する。
 *   出すかどうかの判定で Stripe には聞かない
 * - 出す相手: 7 日以内に作った最後の決済が完了していない人。プランに入っている・お試し中（ライト1日体験を含む）の人には出さない
 * - 1 つの決済につき 1 回。閉じた・押した決済は二度と出さない。押した人には 7 日間ほかの決済でも出さない（押した先でまたやめた人に繰り返さない）
 * - 作ってすぐ（15 分以内）は出さない（決済画面を開いたまま・支払いの反映待ちの人に出さないため）
 * wrangler の var CHECKOUT_RECOVERY を "0" にすると止まる（記録は続ける）
 */
export var CHECKOUT_RECOVERY_WINDOW_SECONDS = 7 * 86400
export var CHECKOUT_RECOVERY_MIN_AGE_SECONDS = 15 * 60
// 出したのに閉じも押しもしなかった（ページを離れた）ときに、もう一度出してよい期間
export var CHECKOUT_RECOVERY_SHOWN_TTL_SECONDS = 86400

export var CHECKOUT_KINDS = ["subscription", "trial", "prepaid_pass"]

export var isCheckoutRecoveryEnabled = (env) => String(env?.CHECKOUT_RECOVERY ?? "1") !== "0"

/**
 * 決済画面を作った記録（失敗しても決済は止めない）
 */
export var recordCheckoutSession = async (db, props) => {
  if (!props.sessionId || !props.userId || !CHECKOUT_KINDS.includes(props.kind)) return
  try {
    await db.execute(
      `INSERT INTO checkout_sessions (session_id, user_id, kind, pass_type, interval, locale, status, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, 'open', $7)
        ON CONFLICT (session_id) DO NOTHING`,
      [
        String(props.sessionId),
        String(props.userId),
        props.kind,
        props.passType,
        props.interval === "year" ? "year" : "month",
        props.locale === "en" || props.locale === "ja" ? props.locale : null,
        props.now ?? Math.floor(Date.now() / 1000)
      ]
    )
  } catch (error) {
    console.error("[checkout-recovery] record failed", error instanceof Error ? error.message : String(error))
  }
}

/**
 * webhook（checkout.session.completed / checkout.session.expired）で状態を更新する。
 * 記録にない決済（コイン・ポイントなど）は何もしない。
 * 完了したら、7 日以内に「お手続きの続き」を押した同じ人の決済に、この決済を「戻ってきた」として記録する
 */
export var applyCheckoutSessionEvent = async (db, eventType, session, now = Math.floor(Date.now() / 1000)) => {
  const sessionId = session?.id
  if (!sessionId) return
  try {
    if (eventType === "checkout.session.expired") {
      await db.execute(
        "UPDATE checkout_sessions SET status = 'expired', expired_at = $1 WHERE session_id = $2 AND status = 'open'",
        [now, String(sessionId)]
      )
      return
    }
    if (eventType !== "checkout.session.completed") return
    const row = await db.queryOne("SELECT user_id, status FROM checkout_sessions WHERE session_id = $1", [String(sessionId)])
    if (!row || row.status === "complete") return
    await db.execute(
      "UPDATE checkout_sessions SET status = 'complete', completed_at = $1 WHERE session_id = $2",
      [now, String(sessionId)]
    )
    await db.execute(
      `UPDATE checkout_sessions SET recovered_session_id = $1, recovered_at = $2
        WHERE user_id = $3 AND session_id <> $1 AND recovered_session_id IS NULL
          AND prompt_resumed_at IS NOT NULL AND prompt_resumed_at > $4`,
      [String(sessionId), now, String(row.user_id), now - CHECKOUT_RECOVERY_WINDOW_SECONDS]
    )
  } catch (error) {
    console.error("[checkout-recovery] webhook update failed", error instanceof Error ? error.message : String(error))
  }
}

/**
 * 今出す「お手続きの続き」（出さないときは null）
 * 返す内容: 前の決済の選択（プラン・払い方）と、その金額、同じプランの自動更新なしのパスの金額
 */
export var getCheckoutRecovery = async (db, env, userId, now = Math.floor(Date.now() / 1000)) => {
  if (!isCheckoutRecoveryEnabled(env)) return null
  const id = String(userId)
  const latest = await db.queryOne(
    `SELECT * FROM checkout_sessions
      WHERE user_id = $1 AND created_at > $2
      ORDER BY created_at DESC LIMIT 1`,
    [id, now - CHECKOUT_RECOVERY_WINDOW_SECONDS]
  )
  if (!latest) return null
  if (latest.status === "complete") return null
  if (Number(latest.created_at) > now - CHECKOUT_RECOVERY_MIN_AGE_SECONDS) return null
  if (latest.prompt_dismissed_at != null || latest.prompt_resumed_at != null) return null
  if (latest.prompt_shown_at != null && Number(latest.prompt_shown_at) < now - CHECKOUT_RECOVERY_SHOWN_TTL_SECONDS) return null
  const recentlyResumed = await db.queryOne(
    "SELECT session_id FROM checkout_sessions WHERE user_id = $1 AND prompt_resumed_at > $2 LIMIT 1",
    [id, now - CHECKOUT_RECOVERY_WINDOW_SECONDS]
  )
  if (recentlyResumed) return null
  const [current, liteDayTrial, pricing] = await Promise.all([
    getCurrentSubscription(db, id),
    getLiteDayTrial(db, env, id, now),
    getPricingSettings(db)
  ])
  if (current) return null
  if (liteDayTrial?.status === "active") return null
  let kind = latest.kind
  const passType = latest.pass_type
  const interval = latest.interval === "year" ? "year" : "month"
  // お試しが使えなくなっていたら（受付停止など）、同じライトの月払いで出す
  if (kind === "trial") {
    const eligibility = await getTrialEligibility(db, env, id)
    if (!eligibility.eligible) kind = "subscription"
  }
  const amountYen = getPlanAmount(pricing, passType, interval)
  return {
    sessionId: latest.session_id,
    kind,
    passType: kind === "trial" ? TRIAL_PASS_TYPE : passType,
    interval: kind === "trial" ? "month" : interval,
    amountYen,
    // 月払いはプランに入っていない人に初月半額のクーポンが付く（routes/stripe.ts の /checkout/subscription と同じ条件）
    firstMonthHalfPrice: kind === "subscription" && interval === "month" && Boolean(env?.FIRST_MONTH_COUPON_ID),
    // 自動更新なしのパス（同じプラン・同じ期間。お試しはライト 1 か月）
    prepaidPass: { passType, interval: kind === "trial" ? "month" : interval, amountYen },
    createdAt: Number(latest.created_at),
    expired: latest.status === "expired"
  }
}

/**
 * 出した・閉じた・押したを記録する（本人の決済だけ）
 * action: shown / dismissed / resumed。resumed の choice は same（同じ払い方）/ prepaid（パス）
 */
export var markCheckoutRecovery = async (db, props) => {
  const now = props.now ?? Math.floor(Date.now() / 1000)
  const params = [String(props.sessionId), String(props.userId), now]
  if (props.action === "shown") {
    await db.execute(
      "UPDATE checkout_sessions SET prompt_shown_at = COALESCE(prompt_shown_at, $3) WHERE session_id = $1 AND user_id = $2",
      params
    )
    return true
  }
  if (props.action === "dismissed") {
    await db.execute(
      "UPDATE checkout_sessions SET prompt_dismissed_at = COALESCE(prompt_dismissed_at, $3), prompt_shown_at = COALESCE(prompt_shown_at, $3) WHERE session_id = $1 AND user_id = $2",
      params
    )
    return true
  }
  if (props.action === "resumed") {
    await db.execute(
      `UPDATE checkout_sessions SET prompt_resumed_at = COALESCE(prompt_resumed_at, $3), prompt_choice = COALESCE(prompt_choice, $4),
          prompt_shown_at = COALESCE(prompt_shown_at, $3)
        WHERE session_id = $1 AND user_id = $2`,
      [...params, props.choice === "prepaid" ? "prepaid" : "same"]
    )
    return true
  }
  return false
}
