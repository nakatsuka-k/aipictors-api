// マーケット: 出品者の登録・商品の作成・ファイル・公開、購入（プレミアムコインだけ・有料分の報酬の行き先 STRIPE / MANUAL / COIN・二度押し・残高不足・自分の商品）、
// ファイルを受け取れる人、R18 の手動振込の申請・振込済み・差し戻し、返金での取り消し、コインの総量が合うこと
import assert from "node:assert/strict"
import { Miniflare } from "miniflare"
import { createTestD1 } from "./d1.mts"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const { app } = await import(`${API}/app.ts`)
const { calcMarketSettlement, calcManualPayout } = await import(`${API}/lib/market/config.ts`)
const { reverseManualEarningsForSenderRefund } = await import(`${API}/lib/market/manual-payouts.ts`)

const d1 = await createTestD1()
const db = d1.db
const mf = new Miniflare({ modules: true, script: "export default { fetch() { return new Response('ok') } }", d1Databases: ["CORE"] })
const CORE = await mf.getD1Database("CORE")
await CORE.prepare("CREATE TABLE wp_users (ID INTEGER PRIMARY KEY, user_login TEXT)").run()
await CORE.prepare("CREATE TABLE user_profiles (userId INTEGER PRIMARY KEY, userName TEXT, iconUrl TEXT, fcm_token TEXT, web_fcm_token TEXT)").run()
for (const id of [1, 2, 3, 4]) {
  await CORE.prepare("INSERT INTO wp_users (ID, user_login) VALUES (?1, ?2)").bind(id, `login${id}`).run()
  await CORE.prepare("INSERT INTO user_profiles (userId, userName) VALUES (?1, ?2)").bind(id, `user${id}`).run()
}

// R2 の代わり
const objects = new Map<string, Uint8Array>()
const MARKET_FILES = {
  async put(key: string, body: ReadableStream | ArrayBuffer | Uint8Array) {
    const bytes = body instanceof Uint8Array ? body : new Uint8Array(await new Response(body as any).arrayBuffer())
    objects.set(key, bytes)
    return { size: bytes.byteLength }
  },
  async get(key: string) {
    const bytes = objects.get(key)
    return bytes ? { body: new Response(bytes).body, size: bytes.byteLength } : null
  },
  async delete(key: string) {
    objects.delete(key)
  },
}

const env: Record<string, unknown> = {
  DB: d1.DB,
  GENLOG: d1.GENLOG,
  SYSTEM_CORE: CORE,
  INTERNAL_API_TOKEN: "internal",
  CREATOR_PAYOUT_ENABLED: "1",
  MARKET_FEE_PPM: "100000",
  MARKET_BANK_KEY: "test-key",
  MARKET_FILES,
}
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} }
const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await app.fetch(
    new Request(`http://api.test/internal/market${path}`, {
      method,
      headers: { authorization: "Bearer internal", "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
    }),
    env,
    ctx,
  )
  const type = res.headers.get("content-type") ?? ""
  return { status: res.status, body: type.includes("json") ? ((await res.json()) as any) : await res.arrayBuffer() }
}
const NOW = Math.floor(Date.now() / 1000)

let lotSeq = 1
const giveLot = async (userId: string, coinType: "FREE" | "PREMIUM", amount: number, paidRatioPpm = 0) => {
  await db.execute(`INSERT INTO coin_balances(user_id, free_balance, premium_balance, updated_at) VALUES ($1, 0, 0, $2) ON CONFLICT (user_id) DO NOTHING`, [userId, NOW])
  await db.execute(
    `INSERT INTO coin_lots(user_id, coin_type, remaining, locked_amount, source_kind, source_ref_id, expires_at, created_at, updated_at, paid_ratio_ppm)
     VALUES ($1, $2, $3, 0, 'TEST', $4, NULL, $5, $5, $6)`,
    [userId, coinType, amount, `test-${lotSeq++}`, NOW, paidRatioPpm],
  )
  await db.execute(
    `UPDATE coin_balances SET free_balance = (SELECT COALESCE(SUM(remaining),0) FROM coin_lots WHERE user_id = $1 AND coin_type = 'FREE'),
       premium_balance = (SELECT COALESCE(SUM(remaining),0) FROM coin_lots WHERE user_id = $1 AND coin_type = 'PREMIUM') WHERE user_id = $1`,
    [userId],
  )
}
const balance = async (userId: string) => {
  const row = await db.queryOne<any>(`SELECT free_balance, premium_balance FROM coin_balances WHERE user_id = $1`, [userId])
  const lots = await db.queryOne<any>(
    `SELECT COALESCE(SUM(CASE WHEN coin_type = 'FREE' THEN remaining END), 0) AS f, COALESCE(SUM(CASE WHEN coin_type = 'PREMIUM' THEN remaining END), 0) AS p FROM coin_lots WHERE user_id = $1`,
    [userId],
  )
  assert.equal(Number(row?.premium_balance ?? 0), Number(lots.p), "残高とロットが合う")
  return { free: Number(lots.f), premium: Number(lots.p) }
}

// ---- 計算 ----
assert.deepEqual(calcMarketSettlement({ priceCoins: 1000, paidCoins: 800, feePpm: 100000, eligible: true }), { feeCoins: 100, netCoins: 900, earnedCoins: 720, settlePremiumCoins: 180 })
assert.deepEqual(calcMarketSettlement({ priceCoins: 1000, paidCoins: 800, feePpm: 100000, eligible: false }), { feeCoins: 100, netCoins: 900, earnedCoins: 0, settlePremiumCoins: 900 })
assert.deepEqual(calcManualPayout({ grossYen: 10000, taxKind: "INDIVIDUAL" }), { grossYen: 10000, withholdingYen: 1021, feeYen: 500, netYen: 8479 })

// ---- 出品者の登録 ----
let r = await call("POST", "/products", { userId: "1", title: "x", priceCoins: 100 })
assert.equal(r.body.error, "TERMS_REQUIRED", "規約に同意するまで出品できない")
r = await call("POST", "/sellers", { userId: "1", agree: true, adult: false, bio: "全年齢の人" })
assert.equal(r.status, 200)
r = await call("POST", "/sellers", { userId: "2", agree: true, adult: true, bio: "R18 の人" })
assert.equal(r.body.data.seller.adultDeclared, true)

// 全年齢の出品者は R18 を出せない
r = await call("POST", "/products", { userId: "1", title: "R18", rating: "R18", priceCoins: 100 })
assert.equal(r.body.error, "ADULT_REQUIRED")
r = await call("POST", "/products", { userId: "1", title: "高すぎ", priceCoins: 9999999 })
assert.equal(r.body.error, "INVALID_PRICE")

// ---- 商品を作る（全年齢: 出品者1、R18: 出品者2） ----
r = await call("POST", "/products", {
  userId: "1",
  title: "壁紙セット",
  rating: "G",
  category: "WALLPAPER",
  priceCoins: 1000,
  tags: ["#壁紙", "風景", "風景", "  "],
  coverUrl: "https://image.aipictors.com/cover.webp",
  sampleUrls: ["https://image.aipictors.com/s1.webp", "https://evil.example.com/x.png"],
})
assert.equal(r.status, 200, JSON.stringify(r.body))
const safe = r.body.data.product
assert.deepEqual(safe.tags, ["壁紙", "風景"], "タグは # と重複を外す")
assert.deepEqual(safe.sampleUrls, ["https://image.aipictors.com/s1.webp"], "外のサイトの画像は入れない")
assert.equal(safe.status, "DRAFT")

r = await call("POST", `/products/${safe.id}/status`, { userId: "1", action: "publish" })
assert.equal(r.body.error, "FILES_REQUIRED", "ファイルがないと公開できない")

// ファイル
r = await call("PUT", `/products/${safe.id}/files?userId=1&name=${encodeURIComponent("a/b.png")}`, new Uint8Array([1, 2, 3]), { "content-type": "image/png", "content-length": "3" })
assert.equal(r.status, 200, JSON.stringify(r.body))
assert.equal(r.body.data.files[0].name, "a_b.png")
r = await call("PUT", `/products/${safe.id}/files?userId=1&name=x.exe`, new Uint8Array([1]), { "content-type": "application/x-msdownload", "content-length": "1" })
assert.equal(r.body.error, "INVALID_FILE_TYPE")
r = await call("PUT", `/products/${safe.id}/files?userId=3&name=x.png`, new Uint8Array([1]), { "content-type": "image/png", "content-length": "1" })
assert.equal(r.body.error, "NOT_FOUND", "他人の商品にファイルを足せない")

r = await call("POST", `/products/${safe.id}/status`, { userId: "1", action: "publish" })
assert.equal(r.body.data.product.status, "ACTIVE")

r = await call("POST", "/products", { userId: "2", title: "R18 イラスト集", rating: "R18", priceCoins: 2000, tags: ["オリジナル"], coverUrl: "https://image.aipictors.com/r.webp" })
const adult = r.body.data.product
await call("PUT", `/products/${adult.id}/files?userId=2&name=set.zip`, new Uint8Array([9, 9]), { "content-type": "application/zip", "content-length": "2" })
await call("POST", `/products/${adult.id}/status`, { userId: "2", action: "publish" })

// ---- 一覧 ----
r = await call("GET", "/products?rating=safe")
assert.deepEqual(r.body.data.products.map((p: any) => p.id), [safe.id], "全年齢だけ")
r = await call("GET", "/products?rating=all")
assert.equal(r.body.data.products.length, 2)
r = await call("GET", `/products?tag=${encodeURIComponent("風景")}`)
assert.deepEqual(r.body.data.products.map((p: any) => p.id), [safe.id])
r = await call("GET", "/home?rating=all")
assert.equal(r.status, 200)
assert.ok(r.body.data.users["1"], "出品者の名前が付く")
assert.deepEqual(r.body.data.stats, { productCount: 2, sellerCount: 2 })
assert.deepEqual(r.body.data.popular, [], "まだ売れていなければ人気に出さない")
r = await call("GET", "/products?rating=all&minPrice=1001")
assert.deepEqual(r.body.data.products.map((p: any) => p.id), [adult.id], "価格の下限")
r = await call("GET", "/products?rating=all&maxPrice=1999")
assert.deepEqual(r.body.data.products.map((p: any) => p.id), [safe.id], "価格の上限")
r = await call("GET", "/products?rating=all&sort=expensive")
assert.deepEqual(r.body.data.products.map((p: any) => p.id), [adult.id, safe.id], "高い順")
r = await call("GET", "/sitemap")
assert.equal(r.body.data.products.length, 2, "サイトマップに販売中の商品")
assert.equal(r.body.data.sellers.length, 2)
r = await call("GET", `/products?rating=all&q=${encodeURIComponent("オリジ")}`)
assert.deepEqual(r.body.data.products.map((p: any) => p.id), [adult.id], "キーワードはタグにも当たる")

// 買っていない人はファイルを見られない
r = await call("GET", `/products/${safe.id}?viewerUserId=3`)
assert.equal(r.body.data.files, null)
assert.equal(r.body.data.purchased, false)

// ---- 購入 ----
// 出品者1 はクリエイター報酬に参加中（全年齢の売上は Stripe の報酬）
await db.execute(`INSERT INTO creator_payout_profiles(user_id, status, terms_version, joined_at, created_at, updated_at) VALUES ('1', 'JOINED', 'v', $1, $1, $1)`, [NOW])

await giveLot("3", "FREE", 5000) // フリーコインでは買えない
r = await call("POST", `/products/${safe.id}/purchase`, { userId: "3", clientKey: "k1", priceCoins: 1000 })
assert.equal(r.body.error, "INSUFFICIENT_COINS", "フリーコインでは買えない")
await giveLot("3", "PREMIUM", 1000, 800000) // 有料 80%
await giveLot("3", "PREMIUM", 3000, 1000000)

r = await call("POST", `/products/${safe.id}/purchase`, { userId: "3", clientKey: "k1", priceCoins: 999 })
assert.equal(r.body.error, "PRICE_CHANGED")
r = await call("POST", `/products/${safe.id}/purchase`, { userId: "1", clientKey: "k1", priceCoins: 1000 })
assert.equal(r.body.error, "SELF_PURCHASE")

const sellerBefore = await balance("1")
r = await call("POST", `/products/${safe.id}/purchase`, { userId: "3", clientKey: "k1", priceCoins: 1000 })
assert.equal(r.status, 200, JSON.stringify(r.body))
let p1 = await db.queryOne<any>(`SELECT * FROM market_purchases WHERE id = $1`, [Number(r.body.data.purchaseId)])
assert.equal(Number(p1.paid_coins), 800, "期限の近い（id の小さい）ロットから: 1000 × 80%")
assert.equal(Number(p1.fee_coins), 100)
assert.equal(Number(p1.earned_coins), 720, "900 × 800/1000")
assert.equal(Number(p1.settle_premium_coins), 180)
assert.equal(p1.payout_channel, "STRIPE")
const ce = await db.queryOne<any>(`SELECT * FROM creator_earnings WHERE source = $1`, [`market:${p1.id}`])
assert.equal(ce.kind, "MARKET")
assert.equal(Number(ce.amount_milliyen), 720 * 500, "0.5 円/枚")
assert.equal((await balance("1")).premium - sellerBefore.premium, 180, "残りはコインで")
assert.deepEqual(await balance("3"), { free: 5000, premium: 3000 })

// 二度押し・同じ商品をもう一度
r = await call("POST", `/products/${safe.id}/purchase`, { userId: "3", clientKey: "k1", priceCoins: 1000 })
assert.equal(r.body.data.duplicated, true)
r = await call("POST", `/products/${safe.id}/purchase`, { userId: "3", clientKey: "k2", priceCoins: 1000 })
assert.equal(r.body.data.duplicated, true, "同じ商品は 1 回だけ")
assert.equal((await balance("3")).premium, 3000, "コインは 1 回しか減らない")

// 買った人はファイルを受け取れる
r = await call("GET", `/products/${safe.id}?viewerUserId=3`)
assert.equal(r.body.data.purchased, true)
const fileId = r.body.data.files[0].id
r = await call("GET", `/files/${fileId}?userId=3`)
assert.deepEqual([...new Uint8Array(r.body)], [1, 2, 3])
r = await call("GET", `/files/${fileId}?userId=4`)
assert.equal(r.status, 403, "買っていない人は受け取れない")

// 売れたあとはファイルを外せない・年齢区分を変えられない
r = await call("POST", `/products/${safe.id}/files/${fileId}/remove`, { userId: "1" })
assert.equal(r.body.error, "SOLD_FILES_LOCKED")
r = await call("POST", "/products", { userId: "1", productId: safe.id, title: "壁紙セット", rating: "R15", priceCoins: 1000 })
assert.equal(r.body.error, "RATING_LOCKED")

// R18: 手動振込の報酬
r = await call("POST", `/products/${adult.id}/purchase`, { userId: "3", clientKey: "k3", priceCoins: 2000 })
assert.equal(r.status, 200, JSON.stringify(r.body))
const p2 = await db.queryOne<any>(`SELECT * FROM market_purchases WHERE id = $1`, [Number(r.body.data.purchaseId)])
assert.equal(p2.payout_channel, "MANUAL")
assert.equal(Number(p2.earned_coins), 1800)
assert.equal(Number(await db.queryOne<any>(`SELECT COUNT(*) AS n FROM creator_earnings WHERE source = $1`, [`market:${p2.id}`]).then((x) => x.n)), 0, "R18 は Stripe に入れない")
const me = await db.queryOne<any>(`SELECT * FROM manual_earnings WHERE source = $1`, [`market:${p2.id}`])
assert.equal(Number(me.amount_milliyen), 1800 * 500)

// 報酬に不参加なら全部コイン
await db.execute(`UPDATE creator_payout_profiles SET status = 'LEFT' WHERE user_id = '1'`)
r = await call("POST", "/products", { userId: "1", title: "2つ目", priceCoins: 100, coverUrl: "https://image.aipictors.com/c2.webp" })
const second = r.body.data.product
await call("PUT", `/products/${second.id}/files?userId=1&name=b.png`, new Uint8Array([5]), { "content-type": "image/png", "content-length": "1" })
await call("POST", `/products/${second.id}/status`, { userId: "1", action: "publish" })
await giveLot("4", "PREMIUM", 100, 1000000)
r = await call("POST", `/products/${second.id}/purchase`, { userId: "4", clientKey: "z", priceCoins: 100 })
const p3 = await db.queryOne<any>(`SELECT * FROM market_purchases WHERE id = $1`, [Number(r.body.data.purchaseId)])
assert.equal(p3.payout_channel, "COIN")
assert.equal(Number(p3.settle_premium_coins), 90)

// コインの総量: ロット + 手数料 + 報酬にした分 = 配った分
const lots = await db.queryOne<any>(`SELECT COALESCE(SUM(remaining), 0) AS n FROM coin_lots WHERE coin_type = 'PREMIUM'`)
const fees = await db.queryOne<any>(`SELECT COALESCE(SUM(fee_coins + earned_coins), 0) AS n FROM market_purchases`)
assert.equal(Number(lots.n) + Number(fees.n), 1000 + 3000 + 100, "コインが増えも減りもしない")

// ---- 手動振込 ----
r = await call("GET", "/manual-payouts/2")
assert.equal(r.body.data.availableYen, 0)
assert.equal(r.body.data.holdingYen, 900, "7 日の保留中")
const bank = { taxKind: "INDIVIDUAL", legalName: "山田 花子", legalNameKana: "ヤマダ ハナコ", birthDate: "1990-01-02", postalCode: "100-0001", address: "東京都千代田区", bankName: "テスト銀行", branchName: "本店", accountType: "SAVINGS", accountNumber: "1234567", accountHolderKana: "ヤマダ ハナコ" }
r = await call("POST", "/manual-payouts/request", { userId: "2", ...bank })
assert.equal(r.body.error, "BELOW_MINIMUM", "保留中は申請できない")
await db.execute(`UPDATE manual_earnings SET available_at = $1, coins = 7000, amount_milliyen = 3500000`, [NOW - 1])
r = await call("POST", "/manual-payouts/request", { userId: "2", ...bank, birthDate: "2015-01-01" })
assert.equal(r.body.error, "UNDER_18")
r = await call("POST", "/manual-payouts/request", { userId: "2", ...bank })
assert.equal(r.status, 200, JSON.stringify(r.body))
assert.equal(r.body.data.grossYen, 3500)
assert.equal(r.body.data.withholdingYen, 357)
assert.equal(r.body.data.netYen, 3500 - 357 - 500)
r = await call("POST", "/manual-payouts/request", { userId: "2", ...bank })
assert.equal(r.body.error, "BELOW_MINIMUM", "もう申請に入っている")
const stored = await db.queryOne<any>(`SELECT bank_encrypted FROM manual_payout_requests WHERE user_id = '2'`)
assert.ok(!String(stored.bank_encrypted).includes("1234567"), "口座番号はそのまま保存しない")
r = await call("GET", "/admin/manual-payouts")
assert.equal(r.body.data.requests[0].bank.accountNumber, "1234567", "運営には読める")
const requestId = r.body.data.requests[0].id
r = await call("POST", `/admin/manual-payouts/${requestId}`, { action: "reject", actorUserId: "9", note: "口座名義が違います" })
assert.equal(r.status, 200)
assert.equal((await call("GET", "/manual-payouts/2")).body.data.availableYen, 3500, "差し戻すと保留明けに戻る")
r = await call("POST", "/manual-payouts/request", { userId: "2", ...bank })
const id2 = r.body.data.requestId
r = await call("POST", `/admin/manual-payouts/${id2}`, { action: "paid", actorUserId: "9" })
assert.equal(r.status, 200)
r = await call("POST", `/admin/manual-payouts/${id2}`, { action: "paid", actorUserId: "9" })
assert.equal(r.body.error, "INVALID_STATE", "二重に振込済みにしない")
const summary = (await call("GET", "/manual-payouts/2")).body.data
assert.equal(summary.paidYen, 3500)

// 返金: 振込済みの分はマイナスの行で次回から差し引く
const rev = await reverseManualEarningsForSenderRefund({ db, senderUserId: "3", since: 0, maxCoins: 1000, reason: "coin_refund", now: NOW })
assert.equal(rev.reversedCoins, 1000)
const claw = await db.queryOne<any>(`SELECT * FROM manual_earnings WHERE kind = 'CLAWBACK'`)
assert.equal(Number(claw.amount_milliyen), -500000)

// ---- 通報 ----
for (const u of ["1", "3", "4"]) await call("POST", `/products/${adult.id}/report`, { userId: u, reason: "test" })
r = await call("POST", `/products/${adult.id}/report`, { userId: "3", reason: "again" })
const reported = await db.queryOne<any>(`SELECT report_count FROM market_products WHERE id = $1`, [Number(adult.id)])
assert.equal(Number(reported.report_count), 3, "1 人 1 回")

console.log("market.d1-test: ok")
await mf.dispose()
await d1.dispose()
