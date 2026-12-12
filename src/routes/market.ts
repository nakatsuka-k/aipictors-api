// @ts-nocheck
// マーケット（market.aipictors.com）の入口。フロントのサーバー（/api/market、ログインを確かめたあと）から呼ぶ
import { Hono } from "hono"
import { requireInternalAuth } from "../lib/auth"
import { getDb, getNow } from "../lib/db"
import { json } from "../lib/json"
import { loadRequestUsers } from "../lib/coin-requests/service"
import { sendPush } from "../lib/coin-requests/notify"
import { postStaffNotice } from "../lib/discord"
import {
  MARKET_CATEGORIES,
  MARKET_FILE_MAX_BYTES,
  MARKET_FILE_TYPES,
  MARKET_MAX_COINS,
  MARKET_MIN_COINS,
  MARKET_RATE_MILLIYEN,
  MARKET_RATINGS,
  MARKET_TERMS_VERSION,
  getMarketConfig,
} from "../lib/market/config"
import {
  adminSetProductStatus,
  changeProductStatus,
  getProductRow,
  getSalesSummary,
  getSeller,
  hasPurchased,
  listPopularTags,
  countMarket,
  listProducts,
  listProductsForAdmin,
  listPurchases,
  listRecommendedSellers,
  reportProduct,
  saveProduct,
  saveSeller,
  toProduct,
} from "../lib/market/service"
import { canAccessFiles, deleteFile, listFiles, readFile, uploadFile } from "../lib/market/files"
import { purchaseProduct } from "../lib/market/purchase"
import { getManualPayoutSummary, listManualPayoutRequests, requestManualPayout, settleManualPayoutRequest } from "../lib/market/manual-payouts"

const STATUS = {
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  SUSPENDED: 403,
  BANNED: 403,
  INSUFFICIENT_COINS: 402,
  PRICE_CHANGED: 409,
  NOT_FOR_SALE: 409,
  ALREADY_REQUESTED: 409,
  CHANGED_RETRY: 409,
  INVALID_STATE: 409,
  DISABLED: 503,
  STORAGE_UNAVAILABLE: 503,
  MANUAL_PAYOUT_DISABLED: 503,
}
const fail = (code) => json({ error: code, data: null }, STATUS[code] ?? 400)
const body = async (c) => (await c.req.json().catch(() => ({}))) ?? {}
const ratingParam = (v) => (v === "safe" || v === "r18" ? v : "all")

/** 一覧に出す商品と出品者の名前・アイコン */
const withUsers = async (c, products, extraUserIds = []) => ({
  products,
  users: await loadRequestUsers(c.env.SYSTEM_CORE, [...products.map((p) => p.userId), ...extraUserIds]),
})

export const marketRoutes = new Hono()
marketRoutes.use("*", requireInternalAuth)

marketRoutes.get("/config", (c) =>
  json({
    error: null,
    data: {
      enabled: getMarketConfig(c.env).enabled,
      feePpm: getMarketConfig(c.env).feePpm,
      manualPayoutEnabled: getMarketConfig(c.env).manualPayoutEnabled,
      rateMilliyen: MARKET_RATE_MILLIYEN,
      minCoins: MARKET_MIN_COINS,
      maxCoins: MARKET_MAX_COINS,
      categories: MARKET_CATEGORIES,
      ratings: MARKET_RATINGS,
      termsVersion: MARKET_TERMS_VERSION,
      fileMaxBytes: MARKET_FILE_MAX_BYTES,
      fileTypes: MARKET_FILE_TYPES,
    },
  }),
)

// ---- 見る（ログインしなくてよい） ----

/** トップ: おすすめ・新着・おすすめの出品者・人気のタグ（とタグごとの商品）を 1 回で */
marketRoutes.get("/home", async (c) => {
  const rating = ratingParam(c.req.query("rating"))
  const db = await getDb(c.env)
  const now = getNow()
  const [recommended, popular, latest, sellers, tags, stats] = await Promise.all([
    listProducts({ db, now, sort: "recommended", rating, limit: 8 }),
    listProducts({ db, now, sort: "popular", rating, limit: 8 }),
    listProducts({ db, now, sort: "new", rating, limit: 8 }),
    listRecommendedSellers({ db, rating, limit: 6 }),
    listPopularTags({ db, rating, limit: 12 }),
    countMarket({ db, rating }),
  ])
  const tagSections = await Promise.all(
    tags.slice(0, 3).map(async (t) => ({ tag: t.tag, products: await listProducts({ db, now, sort: "popular", rating, tag: t.tag, limit: 4 }) })),
  )
  // 人気は売れたものだけ（まだ売れていなければ出さない）
  const popularSold = popular.filter((p) => p.salesCount > 0)
  const all = [...recommended, ...popularSold, ...latest, ...tagSections.flatMap((s) => s.products)]
  const users = await loadRequestUsers(c.env.SYSTEM_CORE, [...all.map((p) => p.userId), ...sellers.map((s) => s.userId)])
  return json({ error: null, data: { recommended, popular: popularSold, latest, sellers, tags, tagSections, stats, users } })
})

marketRoutes.get("/products", async (c) => {
  const q = c.req.query()
  const db = await getDb(c.env)
  const products = await listProducts({
    db,
    now: getNow(),
    sort: q.sort || "new",
    rating: ratingParam(q.rating),
    category: q.category || null,
    tag: q.tag || null,
    userId: q.userId || null,
    q: q.q || null,
    minPrice: q.minPrice || null,
    maxPrice: q.maxPrice || null,
    includeOwn: q.includeOwn === "1" && q.userId && q.viewerUserId === q.userId,
    limit: Number(q.limit ?? 30),
    offset: Number(q.offset ?? 0),
  })
  return json({ error: null, data: await withUsers(c, products) })
})

marketRoutes.get("/products/:id", async (c) => {
  const db = await getDb(c.env)
  const viewer = c.req.query("viewerUserId") || null
  const isStaff = c.req.query("staff") === "1"
  const row = await getProductRow(db, c.req.param("id"))
  const isOwner = Boolean(row && viewer && String(row.user_id) === String(viewer))
  const purchased = row && viewer ? await hasPurchased(db, viewer, row.id) : false
  // 販売中でなくても、本人・買った人・運営は見られる（削除済みは買った人だけ）
  if (!row || (row.status !== "ACTIVE" && !isOwner && !purchased && !isStaff) || (row.status === "DELETED" && !purchased && !isStaff)) return fail("NOT_FOUND")
  const product = toProduct(row)
  const [files, more, seller] = await Promise.all([
    isOwner || purchased || isStaff ? listFiles(db, row.id) : Promise.resolve(null),
    listProducts({ db, now: getNow(), sort: "new", userId: row.user_id, limit: 9 }),
    getSeller(db, row.user_id),
  ])
  const users = await loadRequestUsers(c.env.SYSTEM_CORE, [row.user_id, ...more.map((p) => p.userId)])
  return json({
    error: null,
    data: { product, files, purchased, isOwner, seller: seller ? { bio: seller.bio } : null, moreFromSeller: more.filter((p) => p.id !== product.id).slice(0, 8), users },
  })
})

/** サイトマップ用: 販売中の商品と出品者（id と更新日時だけ） */
marketRoutes.get("/sitemap", async (c) => {
  const db = await getDb(c.env)
  const products = await db.query(
    `SELECT id, user_id, updated_at, published_at FROM market_products WHERE status = 'ACTIVE' ORDER BY id DESC LIMIT 20000`,
    [],
  )
  const sellers = new Map()
  for (const row of products) {
    const updated = Number(row.updated_at ?? row.published_at ?? 0)
    sellers.set(String(row.user_id), Math.max(sellers.get(String(row.user_id)) ?? 0, updated))
  }
  return json({
    error: null,
    data: {
      products: products.map((row) => ({ id: String(row.id), updatedAt: Number(row.updated_at ?? row.published_at ?? 0) })),
      sellers: [...sellers.entries()].map(([userId, updatedAt]) => ({ userId, updatedAt })),
    },
  })
})

marketRoutes.get("/tags", async (c) => {
  const db = await getDb(c.env)
  return json({ error: null, data: { tags: await listPopularTags({ db, rating: ratingParam(c.req.query("rating")), limit: Number(c.req.query("limit") ?? 30) }) } })
})

marketRoutes.get("/sellers/:userId", async (c) => {
  const db = await getDb(c.env)
  const userId = c.req.param("userId")
  const [seller, products] = await Promise.all([
    getSeller(db, userId),
    listProducts({ db, now: getNow(), sort: "new", rating: ratingParam(c.req.query("rating")), userId, limit: 60 }),
  ])
  const users = await loadRequestUsers(c.env.SYSTEM_CORE, [userId])
  return json({ error: null, data: { seller: seller ? { bio: seller.bio, status: seller.status } : null, products, users } })
})

// ---- 出品者 ----

marketRoutes.get("/me/:userId", async (c) => {
  const db = await getDb(c.env)
  const userId = c.req.param("userId")
  const [seller, sales] = await Promise.all([getSeller(db, userId), getSalesSummary({ db, userId })])
  return json({ error: null, data: { seller, sales, termsVersion: MARKET_TERMS_VERSION } })
})

marketRoutes.post("/sellers", async (c) => {
  const input = await body(c)
  if (!input.userId) return fail("FORBIDDEN")
  const db = await getDb(c.env)
  const r = await saveSeller({ db, now: getNow(), userId: input.userId, agree: input.agree === true, adult: input.adult === true, bio: input.bio })
  return r.ok ? json({ error: null, data: { seller: r.seller } }) : fail(r.code)
})

marketRoutes.post("/products", async (c) => {
  const input = await body(c)
  if (!input.userId) return fail("FORBIDDEN")
  if (!getMarketConfig(c.env).enabled) return fail("DISABLED")
  const db = await getDb(c.env)
  const r = await saveProduct({ db, now: getNow(), userId: input.userId, productId: input.productId || null, input })
  return r.ok ? json({ error: null, data: { product: r.product } }) : fail(r.code)
})

/** 公開・販売停止・削除（body の action: publish / hide / delete） */
marketRoutes.post("/products/:id/status", async (c) => {
  const input = await body(c)
  if (!input.userId) return fail("FORBIDDEN")
  const db = await getDb(c.env)
  const r = await changeProductStatus({ db, now: getNow(), userId: input.userId, productId: c.req.param("id"), action: input.action })
  return r.ok ? json({ error: null, data: { product: r.product } }) : fail(r.code)
})

/** ファイルを足す（body がそのままファイル。名前と形式はクエリ） */
marketRoutes.put("/products/:id/files", async (c) => {
  const q = c.req.query()
  if (!q.userId) return fail("FORBIDDEN")
  const db = await getDb(c.env)
  const r = await uploadFile({
    db,
    env: c.env,
    now: getNow(),
    userId: q.userId,
    productId: c.req.param("id"),
    name: q.name,
    contentType: c.req.header("content-type"),
    bytes: Number(c.req.header("content-length") ?? q.size ?? 0),
    body: c.req.raw.body,
  })
  return r.ok ? json({ error: null, data: { files: r.files } }) : fail(r.code)
})

marketRoutes.post("/products/:id/files/:fileId/remove", async (c) => {
  const input = await body(c)
  if (!input.userId) return fail("FORBIDDEN")
  const db = await getDb(c.env)
  const r = await deleteFile({ db, env: c.env, now: getNow(), userId: input.userId, productId: c.req.param("id"), fileId: c.req.param("fileId") })
  return r.ok ? json({ error: null, data: { files: r.files } }) : fail(r.code)
})

/** ファイルの一覧（受け取れる人だけ） */
marketRoutes.get("/products/:id/files", async (c) => {
  const db = await getDb(c.env)
  const product = await getProductRow(db, c.req.param("id"))
  if (!(await canAccessFiles({ db, product, userId: c.req.query("userId"), isStaff: c.req.query("staff") === "1" }))) return fail("FORBIDDEN")
  return json({ error: null, data: { files: await listFiles(db, product.id) } })
})

/** ファイルの中身（受け取れる人だけ。Range 対応） */
marketRoutes.get("/files/:fileId", async (c) => {
  const db = await getDb(c.env)
  const range = c.req.header("range")
  const parsed = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null
  const r = await readFile({
    db,
    env: c.env,
    userId: c.req.query("userId"),
    isStaff: c.req.query("staff") === "1",
    fileId: c.req.param("fileId"),
    range: parsed ? (parsed[2] ? { offset: Number(parsed[1]), length: Number(parsed[2]) - Number(parsed[1]) + 1 } : { offset: Number(parsed[1]) }) : null,
  })
  if (!r) return fail("NOT_FOUND")
  if (r.forbidden) return fail("FORBIDDEN")
  const { object, row } = r
  const headers = new Headers({
    "content-type": row.content_type,
    "cache-control": "private, no-store",
    "accept-ranges": "bytes",
    "content-disposition": `${c.req.query("inline") === "1" ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(row.name)}`,
  })
  if (object.range && parsed) {
    const start = Number(object.range.offset ?? 0)
    const length = Number(object.range.length ?? Number(row.bytes) - start)
    headers.set("content-range", `bytes ${start}-${start + length - 1}/${row.bytes}`)
    headers.set("content-length", String(length))
    return new Response(object.body, { status: 206, headers })
  }
  headers.set("content-length", String(row.bytes))
  return new Response(object.body, { status: 200, headers })
})

// ---- 購入 ----

marketRoutes.post("/products/:id/purchase", async (c) => {
  const input = await body(c)
  if (!input.userId || !input.clientKey) return fail("FORBIDDEN")
  if (!getMarketConfig(c.env).enabled) return fail("DISABLED")
  const db = await getDb(c.env)
  const product = await getProductRow(db, c.req.param("id"))
  if (!product) return fail("NOT_FOUND")
  const now = getNow()
  const r = await purchaseProduct({ db, env: c.env, now, product, buyerUserId: input.userId, clientKey: String(input.clientKey).slice(0, 80), priceCoins: Number(input.priceCoins) })
  if (!r.ok) return fail(r.code)
  if (!r.duplicated) {
    const task = sendPush({
      env: c.env,
      core: c.env.SYSTEM_CORE,
      userId: product.user_id,
      title: "マーケット",
      body: `「${String(product.title).slice(0, 40)}」が売れました（${product.price_coins} コイン）`,
      url: "https://market.aipictors.com/dashboard",
    }).catch(() => {})
    c.executionCtx?.waitUntil?.(task)
  }
  return json({ error: null, data: { purchaseId: String(r.purchaseId), duplicated: Boolean(r.duplicated) } })
})

marketRoutes.get("/purchases/:userId", async (c) => {
  const db = await getDb(c.env)
  const items = await listPurchases({ db, userId: c.req.param("userId"), limit: Number(c.req.query("limit") ?? 60), offset: Number(c.req.query("offset") ?? 0) })
  const users = await loadRequestUsers(c.env.SYSTEM_CORE, items.map((i) => i.product.userId))
  return json({ error: null, data: { items, users } })
})

marketRoutes.post("/products/:id/report", async (c) => {
  const input = await body(c)
  if (!input.userId) return fail("FORBIDDEN")
  const db = await getDb(c.env)
  const now = getNow()
  const r = await reportProduct({ db, now, userId: input.userId, productId: c.req.param("id"), reason: input.reason })
  if (r.ok && !r.duplicated) {
    c.executionCtx?.waitUntil?.(postStaffNotice(c.env, `🛒 マーケットの通報（${r.reportCount} 件目）: https://market.aipictors.com/products/${c.req.param("id")} 理由: ${String(input.reason ?? "").slice(0, 200)}`))
  }
  return r.ok ? json({ error: null, data: { ok: true } }) : fail(r.code)
})

// ---- R18 の売上の手動振込 ----

marketRoutes.get("/manual-payouts/:userId", async (c) => {
  const db = await getDb(c.env)
  return json({ error: null, data: await getManualPayoutSummary({ db, userId: c.req.param("userId"), now: getNow() }) })
})

marketRoutes.post("/manual-payouts/request", async (c) => {
  const input = await body(c)
  if (!input.userId) return fail("FORBIDDEN")
  const db = await getDb(c.env)
  const r = await requestManualPayout({ db, env: c.env, now: getNow(), userId: input.userId, input })
  if (!r.ok) return fail(r.code)
  c.executionCtx?.waitUntil?.(
    postStaffNotice(c.env, `🏦 マーケット（R18）の振込申請: ユーザー ${input.userId}・振込額 ${r.netYen.toLocaleString()} 円（報酬 ${r.grossYen.toLocaleString()} 円）。管理画面 https://www.aipictors.com/market/admin で確認`),
  )
  return json({ error: null, data: r })
})

// ---- 運営 ----

marketRoutes.get("/admin/products", async (c) => {
  const db = await getDb(c.env)
  const products = await listProductsForAdmin({ db, status: c.req.query("status") || "reported", limit: Number(c.req.query("limit") ?? 50), offset: Number(c.req.query("offset") ?? 0) })
  return json({ error: null, data: await withUsers(c, products) })
})

marketRoutes.post("/admin/products/:id/status", async (c) => {
  const input = await body(c)
  const db = await getDb(c.env)
  const r = await adminSetProductStatus({ db, now: getNow(), productId: c.req.param("id"), status: input.status })
  return r.ok ? json({ error: null, data: { product: r.product } }) : fail(r.code)
})

marketRoutes.get("/admin/manual-payouts", async (c) => {
  const db = await getDb(c.env)
  const requests = await listManualPayoutRequests({ db, env: c.env, status: c.req.query("status") || "REQUESTED" })
  const users = await loadRequestUsers(c.env.SYSTEM_CORE, requests.map((r) => r.userId))
  return json({ error: null, data: { requests, users } })
})

/** 振込済みにする（action: paid）/ 差し戻す（action: reject） */
marketRoutes.post("/admin/manual-payouts/:id", async (c) => {
  const input = await body(c)
  const db = await getDb(c.env)
  const r = await settleManualPayoutRequest({ db, now: getNow(), requestId: c.req.param("id"), action: input.action, actorUserId: input.actorUserId, note: input.note })
  return r.ok ? json({ error: null, data: { ok: true } }) : fail(r.code)
})
