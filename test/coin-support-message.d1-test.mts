// 推しのひとことメッセージ: 保存・受け取った人の一覧と通知に出る・200 文字まで・リンク/強い言葉/ブロック/コメント停止は断る・
// 断られたときはコインが動かない・フリー/プレミアムの片方だけに付く・送り直しでは重ならない・戻すとメッセージも消える
import assert from "node:assert/strict"
import { Miniflare } from "miniflare"
import { createTestD1 } from "./d1.mts"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const { app } = await import(`${API}/app.ts`)
const coins = await import(`${API}/lib/coins.ts`)
const message = await import(`${API}/lib/coin-support/message.ts`)
const support = await import(`${API}/lib/coin-support.ts`)

const d1 = await createTestD1()
const db = d1.db
const side = new Miniflare({ modules: true, script: "export default { fetch() { return new Response('ok') } }", d1Databases: ["CORE", "ACTIVITY"] })
const CORE = await side.getD1Database("CORE")
const ACTIVITY = await side.getD1Database("ACTIVITY")
await CORE.prepare("CREATE TABLE wp_users (ID INTEGER PRIMARY KEY, display_name TEXT)").run()
await CORE.prepare("CREATE TABLE user_profiles (userId INTEGER PRIMARY KEY, userName TEXT, fcm_token TEXT, web_fcm_token TEXT)").run()
await CORE.prepare(
  "CREATE TABLE user_settings (userId INTEGER PRIMARY KEY, hide_coin_support INTEGER, notNotificationComment INTEGER, reject_premium_coin_support INTEGER, reject_free_coin_support_receive INTEGER, reject_coin_support INTEGER)",
).run()
await CORE.prepare("CREATE TABLE blocked_users (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, blocked_user_id INTEGER, is_canceled INTEGER DEFAULT 0)").run()
await CORE.prepare("CREATE TABLE moderation_restrictions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, kind TEXT, lifted_at TEXT, ends_at TEXT)").run()
await ACTIVITY.prepare(
  "CREATE TABLE notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, userId INTEGER, workId INTEGER, comment TEXT, stampId INTEGER, ownerUserId INTEGER, notifyInnerCount INTEGER, notifyType INTEGER, notifyTime TEXT, commentId INTEGER)",
).run()
for (const id of [100, 101, 102, 103]) {
  await CORE.prepare("INSERT INTO wp_users (ID, display_name) VALUES (?1, ?2)").bind(id, `login${id}`).run()
  await CORE.prepare("INSERT INTO user_profiles (userId, userName) VALUES (?1, ?2)").bind(id, `user${id}`).run()
}
// 101 は 102 をブロックしている。103 はコメントの投稿を止められている
await CORE.prepare("INSERT INTO blocked_users (user_id, blocked_user_id, is_canceled) VALUES (101, 102, 0)").run()
await CORE.prepare("INSERT INTO moderation_restrictions (user_id, kind) VALUES (103, 'COMMENT')").run()

const env: Record<string, unknown> = { DB: d1.DB, GENLOG: d1.GENLOG, SYSTEM_CORE: CORE, SYSTEM_ACTIVITY: ACTIVITY, INTERNAL_API_TOKEN: "internal" }
let seq = 0
const send = async (input: Record<string, unknown>) => {
  const body = { source: `m-${++seq}`, ...input }
  const waits: Promise<unknown>[] = []
  const res = await app.fetch(
    new Request("http://api.test/internal/coins/support", {
      method: "POST",
      headers: { authorization: "Bearer internal", "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
    { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: () => {} },
  )
  await Promise.all(waits)
  return { status: res.status, json: (await res.json()) as any, source: body.source as string }
}
const balance = async (userId: string) => (await coins.getCoinBalance?.({ db, userId })) ?? null
const notes = async (userId: number) =>
  ((await ACTIVITY.prepare("SELECT comment FROM notifications WHERE userId = ?1 ORDER BY id").bind(userId).all()).results ?? []).map((r: any) => r.comment)

try {
  // 文字の扱い
  assert.equal(message.normalizeSupportMessage("  こんにちは \u0000 "), "こんにちは")
  assert.equal(message.normalizeSupportMessage("   "), null)
  assert.equal(message.normalizeSupportMessage(null), null)
  assert.equal(message.isSupportMessageTooLong("あ".repeat(200)), false)
  assert.equal(message.isSupportMessageTooLong("あ".repeat(201)), true)
  assert.equal(message.isSupportMessageTooLong("😀".repeat(200)), false)
  assert.equal(message.hasRejectedSupportMessageWord("いつも素敵な絵をありがとうございます！"), false)
  assert.equal(message.hasRejectedSupportMessageWord("見て https://example.com"), true)
  assert.equal(message.hasRejectedSupportMessageWord("死ね"), true)
  assert.equal(message.hasRejectedSupportMessageWord("連絡は a@example.com まで"), true)

  await coins.ensureInitialCoinGrant({ db, userId: "100", planType: "FREE" })
  await coins.applyCoinDelta({ db, userId: "100", freeDelta: 100, premiumDelta: 100, kind: "GRANT", reason: "test" })
  await coins.ensureInitialCoinGrant({ db, userId: "102", planType: "FREE" })
  await coins.applyCoinDelta({ db, userId: "102", freeDelta: 100, premiumDelta: 0, kind: "GRANT", reason: "test" })
  await coins.ensureInitialCoinGrant({ db, userId: "103", planType: "FREE" })
  await coins.applyCoinDelta({ db, userId: "103", freeDelta: 100, premiumDelta: 0, kind: "GRANT", reason: "test" })

  const countTransfers = async () => Number((await db.queryOne("SELECT COUNT(*) AS n FROM coin_support_transfers"))?.n ?? 0)

  // ふつうの推し + メッセージ: 通る。受け取った人の一覧と通知に出る
  const ok = await send({ senderUserId: "100", recipientUserId: "101", coinType: "FREE", amount: 5, message: "  いつも楽しみにしています！ " })
  assert.equal(ok.status, 200)
  const summary = await support.getSupportSummary({ db, userId: "101" })
  assert.equal(summary.recentReceivedTransfers[0].message, "いつも楽しみにしています！")
  assert.deepEqual(await notes(101), ["user100さんがあなたを推しました（フリーコイン 5）「いつも楽しみにしています！」"])

  // メッセージなしの推し: 今までどおり（message は null、通知にもかぎ括弧が付かない）
  const plain = await send({ senderUserId: "100", recipientUserId: "101", coinType: "FREE", amount: 2 })
  assert.equal(plain.status, 200)
  const summary2 = await support.getSupportSummary({ db, userId: "101" })
  assert.equal(summary2.recentReceivedTransfers[0].message, null)
  assert.equal((await notes(101))[1], "user100さんがあなたを推しました（フリーコイン 2）")

  // 同じ推しにメッセージを結びつけ直しても 1 件のまま（最後のものに置き換わる）
  await message.saveSupportMessage({ db, senderUserId: "100", recipientUserId: "101", source: ok.source, message: "別の文", now: 1 })
  assert.equal(Number((await db.queryOne("SELECT COUNT(*) AS n FROM coin_support_messages"))?.n), 1)
  await message.saveSupportMessage({ db, senderUserId: "100", recipientUserId: "101", source: ok.source, message: "いつも楽しみにしています！", now: 1 })
  assert.equal(await message.saveSupportMessage({ db, senderUserId: "100", recipientUserId: "101", source: "none", message: "x", now: 1 }), false)

  // 断る: 長すぎる・リンク・強い言葉・ブロック・コメント停止。どれもコインは動かず、記録も残らない
  const before = await countTransfers()
  const beforeCoins = JSON.stringify(await balance("100"))
  const long = await send({ senderUserId: "100", recipientUserId: "101", coinType: "FREE", amount: 1, message: "あ".repeat(201) })
  assert.equal(long.status, 400)
  assert.equal(long.json.code, "SUPPORT_MESSAGE_TOO_LONG")
  const link = await send({ senderUserId: "100", recipientUserId: "101", coinType: "FREE", amount: 1, message: "見に来て https://example.com" })
  assert.equal(link.status, 400)
  assert.equal(link.json.code, "SUPPORT_MESSAGE_REJECTED")
  const abuse = await send({ senderUserId: "100", recipientUserId: "101", coinType: "PREMIUM", amount: 1, message: "ゴミ" })
  assert.equal(abuse.status, 400)
  const blocked = await send({ senderUserId: "102", recipientUserId: "101", coinType: "FREE", amount: 1, message: "こんにちは" })
  assert.equal(blocked.status, 403)
  assert.equal(blocked.json.code, "SUPPORT_MESSAGE_BLOCKED")
  const restricted = await send({ senderUserId: "103", recipientUserId: "101", coinType: "FREE", amount: 1, message: "こんにちは" })
  assert.equal(restricted.status, 403)
  assert.equal(await countTransfers(), before)
  assert.equal(JSON.stringify(await balance("100")), beforeCoins)

  // メッセージなしなら、ブロックされていても今までどおり推せる（メッセージだけの話）
  const blockedNoMessage = await send({ senderUserId: "102", recipientUserId: "101", coinType: "FREE", amount: 1 })
  assert.equal(blockedNoMessage.status, 200)

  // 匿名でもメッセージは受け取る人に届く（送った人の名前は出ない）
  const anon = await send({ senderUserId: "100", recipientUserId: "101", coinType: "PREMIUM", amount: 1, isAnonymous: true, message: "応援しています" })
  assert.equal(anon.status, 200)
  const summary3 = await support.getSupportSummary({ db, userId: "101" })
  assert.equal(summary3.recentReceivedTransfers[0].message, "応援しています")
  assert.equal(summary3.recentReceivedTransfers[0].senderUserId, "__anonymous__")

  // 推しを戻すと、メッセージも消える
  await support.revertSupportTransferBySource({ db, senderUserId: "100", recipientUserId: "101", source: anon.source })
  assert.equal(Number((await db.queryOne("SELECT COUNT(*) AS n FROM coin_support_messages WHERE transfer_id NOT IN (SELECT id FROM coin_support_transfers)"))?.n), 0)
  const summary4 = await support.getSupportSummary({ db, userId: "101" })
  assert.ok(!summary4.recentReceivedTransfers.some((t: any) => t.message === "応援しています"))

  console.log("ok")
} finally {
  await side.dispose()
  d1.dispose()
}
