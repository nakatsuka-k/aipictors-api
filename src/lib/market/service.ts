// @ts-nocheck
// マーケットの商品・出品者・購入の一覧（読み書き）。コインを動かすのは purchase.ts、ファイルは files.ts、R18 の振込は manual-payouts.ts
import {
  ADULT_RATINGS,
  MARKET_CATEGORIES,
  MARKET_DESCRIPTION_MAX,
  MARKET_MAX_COINS,
  MARKET_MIN_COINS,
  MARKET_RATINGS,
  MARKET_SAMPLES_MAX,
  MARKET_TAGS_MAX,
  MARKET_TERMS_VERSION,
  MARKET_TITLE_MAX,
  clampInt,
  cleanImageUrls,
  isAllowedImageUrl,
  normalizeTag,
  parseJsonArray,
} from "./config"

const SAFE_RATINGS = MARKET_RATINGS.filter((r) => !ADULT_RATINGS.includes(r))
const quoteList = (values) => values.map((v) => `'${v}'`).join(", ")

export const toProduct = (row) =>
  row
    ? {
        id: String(row.id),
        userId: String(row.user_id),
        title: row.title,
        description: row.description ?? "",
        category: row.category,
        rating: row.rating,
        priceCoins: Number(row.price_coins),
        tags: parseJsonArray(row.tags),
        coverUrl: row.cover_url ?? null,
        sampleUrls: parseJsonArray(row.sample_urls),
        fileCount: Number(row.file_count ?? 0),
        fileBytes: Number(row.file_bytes ?? 0),
        status: row.status,
        salesCount: Number(row.sales_count ?? 0),
        publishedAt: row.published_at ? Number(row.published_at) : null,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
      }
    : null

const ratingFilter = (rating) => {
  if (rating === "safe") return `p.rating IN (${quoteList(SAFE_RATINGS)})`
  if (rating === "r18") return `p.rating IN (${quoteList(ADULT_RATINGS)})`
  return "1 = 1"
}

const SORTS = {
  new: "p.published_at DESC, p.id DESC",
  popular: "p.sales_count DESC, p.published_at DESC",
  // 売れている・新しいものを上に（1 日たつごとに少しずつ下がる）
  recommended: "(p.sales_count + 1.0) / ((CAST($now AS INTEGER) - COALESCE(p.published_at, p.created_at)) / 86400.0 + 2.0) DESC, p.id DESC",
  cheap: "p.price_coins ASC, p.id DESC",
  expensive: "p.price_coins DESC, p.id DESC",
}

/** 販売中の商品の一覧 */
export const listProducts = async ({ db, now, sort = "new", rating = "all", category = null, tag = null, userId = null, q = null, minPrice = null, maxPrice = null, limit = 30, offset = 0, includeOwn = false }) => {
  const where = [ratingFilter(rating)]
  const params = []
  const add = (sql, value) => {
    params.push(value)
    where.push(sql.replace("?", `$${params.length}`))
  }
  if (includeOwn && userId) {
    add("p.user_id = ?", String(userId))
    where.push("p.status IN ('DRAFT', 'ACTIVE', 'HIDDEN', 'BANNED')")
  } else {
    where.push("p.status = 'ACTIVE'")
    if (userId) add("p.user_id = ?", String(userId))
  }
  if (category && MARKET_CATEGORIES.includes(category)) add("p.category = ?", category)
  if (tag) add("p.id IN (SELECT product_id FROM market_product_tags WHERE tag = ?)", normalizeTag(tag))
  if (q) {
    // タイトルかタグに含まれる
    const like = `%${String(q).slice(0, 50).replace(/[\\%_]/g, (m) => `\\${m}`)}%`
    params.push(like)
    where.push(`(p.title LIKE $${params.length} ESCAPE '\\' OR p.id IN (SELECT product_id FROM market_product_tags WHERE tag LIKE $${params.length} ESCAPE '\\'))`)
  }
  const min = Math.floor(Number(minPrice))
  const max = Math.floor(Number(maxPrice))
  if (minPrice !== null && minPrice !== "" && Number.isFinite(min) && min > 0) add("p.price_coins >= ?", min)
  if (maxPrice !== null && maxPrice !== "" && Number.isFinite(max) && max > 0) add("p.price_coins <= ?", max)
  params.push(now)
  const order = (SORTS[sort] ?? SORTS.new).replace("$now", `$${params.length}`)
  params.push(clampInt(limit, 1, 60, 30), clampInt(offset, 0, 10000, 0))
  const rows = await db.query(
    `SELECT p.* FROM market_products p WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  )
  return rows.map(toProduct)
}

export const getProductRow = (db, productId) =>
  /^\d+$/.test(String(productId)) ? db.queryOne(`SELECT * FROM market_products WHERE id = $1`, [Number(productId)]) : null

export const hasPurchased = async (db, userId, productId) =>
  Boolean(userId) && Boolean(await db.queryOne(`SELECT 1 AS hit FROM market_purchases WHERE buyer_user_id = $1 AND product_id = $2`, [String(userId), Number(productId)]))

/** よく使われているタグ（販売中の商品） */
export const listPopularTags = async ({ db, rating = "all", limit = 20 }) => {
  const rows = await db.query(
    `SELECT t.tag, COUNT(*) AS n FROM market_product_tags t JOIN market_products p ON p.id = t.product_id
      WHERE p.status = 'ACTIVE' AND ${ratingFilter(rating)}
      GROUP BY t.tag ORDER BY n DESC, t.tag LIMIT $1`,
    [clampInt(limit, 1, 50, 20)],
  )
  return rows.map((r) => ({ tag: r.tag, count: Number(r.n) }))
}

/** おすすめの出品者（販売中の商品がある人を、売れた数の多い順） */
export const listRecommendedSellers = async ({ db, rating = "all", limit = 10 }) => {
  const rows = await db.query(
    `SELECT p.user_id, COUNT(*) AS products, SUM(p.sales_count) AS sales, MAX(p.published_at) AS latest, s.bio
       FROM market_products p LEFT JOIN market_sellers s ON s.user_id = p.user_id
      WHERE p.status = 'ACTIVE' AND ${ratingFilter(rating)}
      GROUP BY p.user_id ORDER BY sales DESC, latest DESC LIMIT $1`,
    [clampInt(limit, 1, 30, 10)],
  )
  return rows.map((r) => ({ userId: String(r.user_id), productCount: Number(r.products), salesCount: Number(r.sales ?? 0), bio: r.bio ?? "" }))
}

export const getSeller = async (db, userId) => {
  const row = await db.queryOne(`SELECT * FROM market_sellers WHERE user_id = $1`, [String(userId)])
  return row
    ? {
        userId: String(row.user_id),
        status: row.status,
        termsVersion: row.terms_version,
        agreedAt: Number(row.agreed_at),
        adultDeclared: Boolean(row.adult_declared_at),
        bio: row.bio ?? "",
        needsReagree: row.terms_version !== MARKET_TERMS_VERSION,
      }
    : null
}

/** 出品者の登録（規約の同意・18 歳以上の申告・紹介文）。何度呼んでもよい */
export const saveSeller = async ({ db, now, userId, agree, adult, bio }) => {
  const current = await getSeller(db, userId)
  if (!current && !agree) return { ok: false, code: "TERMS_REQUIRED" }
  if (current?.status === "SUSPENDED") return { ok: false, code: "SUSPENDED" }
  const cleanBio = String(bio ?? current?.bio ?? "").slice(0, 300)
  await db.execute(
    `INSERT INTO market_sellers(user_id, status, terms_version, agreed_at, adult_declared_at, bio, created_at, updated_at)
     VALUES ($1, 'ACTIVE', $2, $3, CASE WHEN $4 = 1 THEN $3 ELSE NULL END, $5, $3, $3)
     ON CONFLICT (user_id) DO UPDATE SET
       terms_version = CASE WHEN $6 = 1 THEN $2 ELSE market_sellers.terms_version END,
       agreed_at = CASE WHEN $6 = 1 THEN $3 ELSE market_sellers.agreed_at END,
       adult_declared_at = CASE WHEN $4 = 1 THEN COALESCE(market_sellers.adult_declared_at, $3) ELSE market_sellers.adult_declared_at END,
       bio = $5, updated_at = $3`,
    [String(userId), MARKET_TERMS_VERSION, now, adult ? 1 : 0, cleanBio, agree ? 1 : 0],
  )
  return { ok: true, seller: await getSeller(db, userId) }
}

const cleanTags = (tags) => [...new Set((Array.isArray(tags) ? tags : []).map(normalizeTag).filter(Boolean))].slice(0, MARKET_TAGS_MAX)

/** 商品の作成・更新（下書きのまま。公開は publishProduct） */
export const saveProduct = async ({ db, now, userId, productId, input }) => {
  const seller = await getSeller(db, userId)
  if (!seller || seller.needsReagree) return { ok: false, code: "TERMS_REQUIRED" }
  if (seller.status !== "ACTIVE") return { ok: false, code: "SUSPENDED" }
  const title = String(input.title ?? "").trim().slice(0, MARKET_TITLE_MAX)
  if (!title) return { ok: false, code: "TITLE_REQUIRED" }
  const rating = MARKET_RATINGS.includes(input.rating) ? input.rating : "G"
  if (ADULT_RATINGS.includes(rating) && !seller.adultDeclared) return { ok: false, code: "ADULT_REQUIRED" }
  const category = MARKET_CATEGORIES.includes(input.category) ? input.category : "ILLUSTRATION"
  const price = Math.floor(Number(input.priceCoins))
  if (!Number.isFinite(price) || price < MARKET_MIN_COINS || price > MARKET_MAX_COINS) return { ok: false, code: "INVALID_PRICE" }
  const description = String(input.description ?? "").slice(0, MARKET_DESCRIPTION_MAX)
  const tags = cleanTags(input.tags)
  const coverUrl = isAllowedImageUrl(input.coverUrl) ? input.coverUrl : null
  const samples = cleanImageUrls(input.sampleUrls, MARKET_SAMPLES_MAX)
  let id = productId ? Number(productId) : null
  if (id) {
    const row = await getProductRow(db, id)
    if (!row || String(row.user_id) !== String(userId) || row.status === "DELETED") return { ok: false, code: "NOT_FOUND" }
    if (row.status === "BANNED") return { ok: false, code: "BANNED" }
    // 売れたあとに年齢区分を変えると、報酬の行き先（Stripe / 手動）と表示が食い違うので変えさせない
    if (Number(row.sales_count) > 0 && row.rating !== rating) return { ok: false, code: "RATING_LOCKED" }
    await db.execute(
      `UPDATE market_products SET title = $2, description = $3, category = $4, rating = $5, price_coins = $6, tags = $7, cover_url = $8, sample_urls = $9, updated_at = $10
        WHERE id = $1`,
      [id, title, description, category, rating, price, JSON.stringify(tags), coverUrl, JSON.stringify(samples), now],
    )
  } else {
    const draftCount = await db.queryOne(`SELECT COUNT(*) AS n FROM market_products WHERE user_id = $1 AND status = 'DRAFT'`, [String(userId)])
    if (Number(draftCount?.n ?? 0) >= 30) return { ok: false, code: "TOO_MANY_DRAFTS" }
    const result = await db.batch([
      {
        text: `INSERT INTO market_products(user_id, title, description, category, rating, price_coins, tags, cover_url, sample_urls, status, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'DRAFT', $10, $10)`,
        params: [String(userId), title, description, category, rating, price, JSON.stringify(tags), coverUrl, JSON.stringify(samples), now],
      },
      { text: `SELECT last_insert_rowid() AS id` },
    ])
    id = Number(result[1].rows[0]?.id)
  }
  await db.batch([
    { text: `DELETE FROM market_product_tags WHERE product_id = $1`, params: [id] },
    ...tags.map((tag) => ({ text: `INSERT INTO market_product_tags(product_id, tag) VALUES ($1, $2) ON CONFLICT DO NOTHING`, params: [id, tag] })),
  ])
  return { ok: true, product: toProduct(await getProductRow(db, id)) }
}

/** 公開・販売停止・削除（本人） */
export const changeProductStatus = async ({ db, now, userId, productId, action }) => {
  const row = await getProductRow(db, productId)
  if (!row || String(row.user_id) !== String(userId) || row.status === "DELETED") return { ok: false, code: "NOT_FOUND" }
  if (row.status === "BANNED") return { ok: false, code: "BANNED" }
  if (action === "publish") {
    if (!row.cover_url) return { ok: false, code: "COVER_REQUIRED" }
    if (Number(row.file_count) === 0) return { ok: false, code: "FILES_REQUIRED" }
    const seller = await getSeller(db, userId)
    if (!seller || seller.status !== "ACTIVE" || seller.needsReagree) return { ok: false, code: "TERMS_REQUIRED" }
    await db.execute(
      `UPDATE market_products SET status = 'ACTIVE', published_at = COALESCE(published_at, $2), updated_at = $2 WHERE id = $1`,
      [Number(productId), now],
    )
  } else if (action === "hide") {
    await db.execute(`UPDATE market_products SET status = 'HIDDEN', updated_at = $2 WHERE id = $1`, [Number(productId), now])
  } else if (action === "delete") {
    // 買った人は削除後もダウンロードできる（ファイルは消さない）
    await db.execute(`UPDATE market_products SET status = 'DELETED', updated_at = $2 WHERE id = $1`, [Number(productId), now])
  } else {
    return { ok: false, code: "INVALID_ACTION" }
  }
  return { ok: true, product: toProduct(await getProductRow(db, productId)) }
}

/** 通報（1 人 1 回。5 件で自動で販売停止にして運営が確かめる） */
export const reportProduct = async ({ db, now, userId, productId, reason }) => {
  const row = await getProductRow(db, productId)
  if (!row || row.status !== "ACTIVE") return { ok: false, code: "NOT_FOUND" }
  const result = await db.batch([
    {
      text: `INSERT INTO market_reports(product_id, user_id, reason, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      params: [Number(productId), String(userId), String(reason ?? "").slice(0, 500), now],
    },
  ])
  if (Number(result[0]?.changes ?? 0) === 0) return { ok: true, duplicated: true }
  await db.execute(
    `UPDATE market_products SET report_count = report_count + 1,
            status = CASE WHEN report_count + 1 >= 5 AND status = 'ACTIVE' THEN 'HIDDEN' ELSE status END, updated_at = $2
      WHERE id = $1`,
    [Number(productId), now],
  )
  return { ok: true, reportCount: Number(row.report_count) + 1 }
}

/** 運営: 販売停止（BANNED）・戻す（HIDDEN） */
export const adminSetProductStatus = async ({ db, now, productId, status }) => {
  if (!["BANNED", "HIDDEN", "ACTIVE"].includes(status)) return { ok: false, code: "INVALID_ACTION" }
  await db.execute(`UPDATE market_products SET status = $2, report_count = CASE WHEN $2 = 'ACTIVE' THEN 0 ELSE report_count END, updated_at = $3 WHERE id = $1`, [Number(productId), status, now])
  return { ok: true, product: toProduct(await getProductRow(db, productId)) }
}

/** 買った商品（新しい順） */
export const listPurchases = async ({ db, userId, limit = 60, offset = 0 }) => {
  const rows = await db.query(
    `SELECT pu.id AS purchase_id, pu.created_at AS purchased_at, pu.price_coins AS paid_price, p.*
       FROM market_purchases pu JOIN market_products p ON p.id = pu.product_id
      WHERE pu.buyer_user_id = $1 ORDER BY pu.id DESC LIMIT $2 OFFSET $3`,
    [String(userId), clampInt(limit, 1, 100, 60), clampInt(offset, 0, 100000, 0)],
  )
  return rows.map((r) => ({ purchaseId: String(r.purchase_id), purchasedAt: Number(r.purchased_at), paidCoins: Number(r.paid_price), product: toProduct(r) }))
}

/** 出品者の売上（商品ごとの数と、最近の売上） */
export const getSalesSummary = async ({ db, userId, limit = 50 }) => {
  const uid = String(userId)
  const [totals, recent, products] = await Promise.all([
    db.queryOne(
      `SELECT COUNT(*) AS n, COALESCE(SUM(price_coins), 0) AS coins, COALESCE(SUM(settle_premium_coins), 0) AS coin_income,
              COALESCE(SUM(CASE WHEN payout_channel = 'STRIPE' THEN earned_milliyen ELSE 0 END), 0) AS stripe_milliyen,
              COALESCE(SUM(CASE WHEN payout_channel = 'MANUAL' THEN earned_milliyen ELSE 0 END), 0) AS manual_milliyen
         FROM market_purchases WHERE seller_user_id = $1`,
      [uid],
    ),
    db.query(
      `SELECT pu.id, pu.product_id, pu.price_coins, pu.settle_premium_coins, pu.earned_milliyen, pu.payout_channel, pu.created_at, p.title
         FROM market_purchases pu JOIN market_products p ON p.id = pu.product_id
        WHERE pu.seller_user_id = $1 ORDER BY pu.id DESC LIMIT $2`,
      [uid, clampInt(limit, 1, 200, 50)],
    ),
    db.query(`SELECT * FROM market_products WHERE user_id = $1 AND status <> 'DELETED' ORDER BY updated_at DESC LIMIT 200`, [uid]),
  ])
  return {
    totals: {
      count: Number(totals?.n ?? 0),
      coins: Number(totals?.coins ?? 0),
      coinIncome: Number(totals?.coin_income ?? 0),
      stripeYen: Math.floor(Number(totals?.stripe_milliyen ?? 0) / 1000),
      manualYen: Math.floor(Number(totals?.manual_milliyen ?? 0) / 1000),
    },
    recent: recent.map((r) => ({
      purchaseId: String(r.id),
      productId: String(r.product_id),
      title: r.title,
      priceCoins: Number(r.price_coins),
      coinIncome: Number(r.settle_premium_coins),
      earnedYen: Number(r.earned_milliyen) / 1000,
      payoutChannel: r.payout_channel,
      createdAt: Number(r.created_at),
    })),
    products: products.map(toProduct),
  }
}

export const listProductsForAdmin = async ({ db, status = "reported", limit = 50, offset = 0 }) => {
  const where = status === "reported" ? "report_count > 0 AND status IN ('ACTIVE', 'HIDDEN')" : `status = '${["ACTIVE", "HIDDEN", "BANNED", "DRAFT"].includes(status) ? status : "ACTIVE"}'`
  const rows = await db.query(`SELECT * FROM market_products WHERE ${where} ORDER BY updated_at DESC LIMIT $1 OFFSET $2`, [
    clampInt(limit, 1, 100, 50),
    clampInt(offset, 0, 100000, 0),
  ])
  return rows.map((r) => ({ ...toProduct(r), reportCount: Number(r.report_count) }))
}

/** マーケット全体の数（販売中の商品・出品者） */
export const countMarket = async ({ db, rating = "all" }) => {
  const row = await db.queryOne(
    `SELECT COUNT(*) AS products, COUNT(DISTINCT p.user_id) AS sellers FROM market_products p WHERE p.status = 'ACTIVE' AND ${ratingFilter(rating)}`,
    [],
  )
  return { productCount: Number(row?.products ?? 0), sellerCount: Number(row?.sellers ?? 0) }
}
