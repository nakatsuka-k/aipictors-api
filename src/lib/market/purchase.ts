// @ts-nocheck
// マーケットの購入: プレミアムコインだけで払い、その場で出品者に渡す（預かりはしない）。
// 「購入の行を条件付きで入れる → 1 行入ったときだけコインを動かす」を 1 つの batch（トランザクション）で行うので、
// 二度押し・同時の購入でもコインは 1 回しか動かない（入らなければ guard が batch 全体を取り消す）
import { guard, guardCleanup, isGuardFailure } from "../db-d1"
import { expireAvailableCoins } from "../coins/balance"
import { getCreatorPayoutConfig } from "../creator-payouts/config"
import { DAY, MARKET_HOLD_DAYS, MARKET_RATE_MILLIYEN, calcMarketSettlement, getMarketConfig, isAdultRating } from "./config"

const lotsSql = `SELECT id, remaining, paid_ratio_ppm,
               SUM(remaining) OVER (ORDER BY expires_at ASC NULLS LAST, id ASC) AS cumulative
          FROM coin_lots
         WHERE user_id = $1 AND coin_type = 'PREMIUM' AND remaining > 0`
// 期限の近いロットから price 枚（$2）を使う
const spendUpdatesSql = `SELECT id, paid_ratio_ppm, min(remaining, max($2 - (cumulative - remaining), 0)) AS spend
          FROM (${lotsSql}) WHERE max($2 - (cumulative - remaining), 0) > 0`
const spendTotalSql = `(SELECT COALESCE(SUM(spend), 0) FROM (${spendUpdatesSql}))`
const paidTotalSql = `(SELECT CAST(COALESCE(SUM(spend * paid_ratio_ppm), 0) AS INTEGER) / 1000000 FROM (${spendUpdatesSql}))`

const recalcBalance = (userParam, nowParam) => ({
  text: `UPDATE coin_balances
           SET free_balance = (SELECT COALESCE(SUM(remaining), 0) FROM coin_lots WHERE user_id = ${userParam} AND coin_type = 'FREE' AND remaining > 0),
               premium_balance = (SELECT COALESCE(SUM(remaining), 0) FROM coin_lots WHERE user_id = ${userParam} AND coin_type = 'PREMIUM' AND remaining > 0),
               updated_at = ${nowParam}
         WHERE user_id = ${userParam}`,
})

/**
 * 売上の有料分をどこに記録するか
 * - 全年齢（G / R15）: 出品者がクリエイター報酬に参加中なら Stripe の報酬（creator_earnings）
 * - R18 / R18G: マーケットの出品者（18 歳以上を申告済み）なら手動の振込の報酬（manual_earnings。Stripe でアダルトを扱わない）
 * - それ以外: 全部プレミアムコイン
 */
export const decideMarketChannel = async ({ db, env, sellerUserId, rating }) => {
  if (isAdultRating(rating)) {
    if (!getMarketConfig(env).manualPayoutEnabled) return "COIN"
    const seller = await db.queryOne(`SELECT status, adult_declared_at FROM market_sellers WHERE user_id = $1`, [String(sellerUserId)])
    return seller?.status === "ACTIVE" && seller.adult_declared_at ? "MANUAL" : "COIN"
  }
  if (!getCreatorPayoutConfig(env).enabled) return "COIN"
  const profile = await db.queryOne(`SELECT status FROM creator_payout_profiles WHERE user_id = $1`, [String(sellerUserId)])
  return profile?.status === "JOINED" ? "STRIPE" : "COIN"
}

/**
 * 購入。product は market_products の行（読んだ時点の値段・年齢区分で買う。変わっていたら PRICE_CHANGED）
 * 返り値: { ok, purchaseId, duplicated? } / { ok: false, code }
 */
export const purchaseProduct = async ({ db, env, now, product, buyerUserId, clientKey, priceCoins }) => {
  const buyer = String(buyerUserId)
  const seller = String(product.user_id)
  if (buyer === seller) return { ok: false, code: "SELF_PURCHASE" }
  if (product.status !== "ACTIVE") return { ok: false, code: "NOT_FOR_SALE" }
  if (Number(priceCoins) !== Number(product.price_coins)) return { ok: false, code: "PRICE_CHANGED" }
  const existing = await db.queryOne(`SELECT id FROM market_purchases WHERE buyer_user_id = $1 AND product_id = $2`, [buyer, Number(product.id)])
  if (existing) return { ok: true, purchaseId: Number(existing.id), duplicated: true }

  await expireAvailableCoins(db, buyer, now)
  const config = getMarketConfig(env)
  const channel = await decideMarketChannel({ db, env, sellerUserId: seller, rating: product.rating })
  const price = Number(product.price_coins)
  // 有料分はまだ分からない（batch の中でロットから決まる）。手数料と手取りは値段だけで決まる
  const { feeCoins, netCoins } = calcMarketSettlement({ priceCoins: price, paidCoins: 0, feePpm: config.feePpm, eligible: false })
  const params = [
    buyer, // $1
    price, // $2
    now, // $3
    Number(product.id), // $4
    seller, // $5
    String(clientKey), // $6
    feeCoins, // $7
    netCoins, // $8
    channel === "COIN" ? 0 : 1, // $9
    channel, // $10
    MARKET_RATE_MILLIYEN, // $11
    now + MARKET_HOLD_DAYS * DAY, // $12
    product.rating, // $13
  ]
  const pid = `(SELECT id FROM market_purchases WHERE buyer_user_id = $1 AND client_key = $6)`
  const source = `'market:' || ${pid}`
  try {
    const results = await db.batch([
      { text: `INSERT INTO coin_balances(user_id, free_balance, premium_balance, updated_at) VALUES ($1, 0, 0, $3) ON CONFLICT (user_id) DO NOTHING`, params },
      { text: `INSERT INTO coin_balances(user_id, free_balance, premium_balance, updated_at) VALUES ($5, 0, 0, $3) ON CONFLICT (user_id) DO NOTHING`, params },
      {
        text: `INSERT INTO market_purchases(product_id, buyer_user_id, seller_user_id, client_key, rating, price_coins, premium_spent, paid_coins, fee_coins, payout_channel, created_at)
               SELECT $4, $1, $5, $6, $13, $2, ${spendTotalSql}, ${paidTotalSql}, $7, $10, $3
                WHERE $1 <> $5 AND ${spendTotalSql} >= $2
                  AND EXISTS (SELECT 1 FROM market_products p WHERE p.id = $4 AND p.user_id = $5 AND p.status = 'ACTIVE' AND p.price_coins = $2 AND p.rating = $13)
               ON CONFLICT DO NOTHING`,
        params,
      },
      guard("changes() = 1"),
      {
        text: `INSERT INTO coin_ledger(user_id, coin_type, delta, kind, reason, source, created_at, expires_at)
               SELECT $1, 'PREMIUM', -${spendTotalSql}, 'CONSUME', 'market purchase', ${source}, $3, NULL`,
        params,
      },
      {
        text: `UPDATE coin_lots SET remaining = coin_lots.remaining - updates.spend, updated_at = $3
                 FROM (${spendUpdatesSql}) AS updates WHERE coin_lots.id = updates.id`,
        params,
      },
      { ...recalcBalance("$1", "$3"), params },
      // 有料の割合の分を報酬に（D1 では数値の引数が REAL になるので整数にしてから割る）
      {
        text: `UPDATE market_purchases
                  SET earned_coins = CASE WHEN $9 = 1 AND price_coins > 0
                                          THEN min(CAST($8 AS INTEGER), (paid_coins * CAST($8 AS INTEGER)) / price_coins) ELSE 0 END
                WHERE id = ${pid}`,
        params,
      },
      {
        text: `UPDATE market_purchases
                  SET settle_premium_coins = CAST($8 AS INTEGER) - earned_coins,
                      earned_milliyen = earned_coins * CAST($11 AS INTEGER),
                      payout_channel = CASE WHEN earned_coins > 0 THEN $10 ELSE 'COIN' END
                WHERE id = ${pid}`,
        params,
      },
      {
        text: `INSERT INTO coin_lots(user_id, coin_type, remaining, locked_amount, source_kind, source_ref_id, granted_by_user_id, expires_at, created_at, updated_at, paid_ratio_ppm)
               SELECT $5, 'PREMIUM', settle_premium_coins, 0, 'MARKET_SALE', 'market:' || id, $1, NULL, $3, $3, 0
                 FROM market_purchases WHERE id = ${pid} AND settle_premium_coins > 0`,
        params,
      },
      {
        text: `INSERT INTO coin_ledger(user_id, coin_type, delta, kind, reason, source, created_at, expires_at)
               SELECT $5, 'PREMIUM', settle_premium_coins, 'GRANT', 'market sale', 'market:' || id, $3, NULL
                 FROM market_purchases WHERE id = ${pid} AND settle_premium_coins > 0`,
        params,
      },
      {
        text: `INSERT INTO creator_earnings(user_id, kind, source, sender_user_id, work_id, coins, rate_milliyen, amount_milliyen, status, available_at, created_at, updated_at)
               SELECT $5, 'MARKET', 'market:' || id, $1, NULL, earned_coins, CAST($11 AS INTEGER), earned_milliyen, 'HELD', $12, $3, $3
                 FROM market_purchases WHERE id = ${pid} AND payout_channel = 'STRIPE' AND earned_coins > 0`,
        params,
      },
      {
        text: `INSERT INTO manual_earnings(user_id, kind, source, sender_user_id, product_id, coins, rate_milliyen, amount_milliyen, status, available_at, created_at, updated_at)
               SELECT $5, 'MARKET', 'market:' || id, $1, $4, earned_coins, CAST($11 AS INTEGER), earned_milliyen, 'HELD', $12, $3, $3
                 FROM market_purchases WHERE id = ${pid} AND payout_channel = 'MANUAL' AND earned_coins > 0`,
        params,
      },
      { ...recalcBalance("$5", "$3"), params },
      { text: `UPDATE market_products SET sales_count = sales_count + 1 WHERE id = $4`, params },
      { text: `SELECT id, earned_coins, earned_milliyen, payout_channel, settle_premium_coins, paid_coins FROM market_purchases WHERE id = ${pid}`, params },
      guardCleanup,
    ])
    const result = results[results.length - 2].rows[0] ?? {}
    return {
      ok: true,
      purchaseId: Number(result.id),
      earnedCoins: Number(result.earned_coins ?? 0),
      payoutChannel: result.payout_channel ?? "COIN",
    }
  } catch (error) {
    if (!isGuardFailure(error)) throw error
    const again = await db.queryOne(`SELECT id FROM market_purchases WHERE buyer_user_id = $1 AND (client_key = $2 OR product_id = $3)`, [buyer, String(clientKey), Number(product.id)])
    if (again) return { ok: true, purchaseId: Number(again.id), duplicated: true }
    const current = await db.queryOne(`SELECT status, price_coins, rating FROM market_products WHERE id = $1`, [Number(product.id)])
    if (!current || current.status !== "ACTIVE") return { ok: false, code: "NOT_FOR_SALE" }
    if (Number(current.price_coins) !== price || current.rating !== product.rating) return { ok: false, code: "PRICE_CHANGED" }
    return { ok: false, code: "INSUFFICIENT_COINS" }
  }
}
