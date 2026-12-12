// 期間限定の企画: タグ付きの投稿に 1 人 1 回の参加賞（期限なしのフリーコイン）・期間外や非公開は対象外・重複画像・抽選
import assert from "node:assert/strict"
import { Miniflare } from "miniflare"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const { runCampaignJob, drawCampaignLottery, CAMPAIGNS } = await import(`${API}/lib/limited-events.ts`)
const { toWorkTime } = await import(`${API}/lib/daily-post-bonus.ts`)

import { createTestD1 } from "./d1.mts"
const d1 = await createTestD1()
const db = d1.db

const coreMf = new Miniflare({ modules: true, script: "export default { fetch() { return new Response('ok') } }", d1Databases: ["CORE"] })
const CORE = await coreMf.getD1Database("CORE")
await CORE.prepare(
  `CREATE TABLE works (id INTEGER PRIMARY KEY AUTOINCREMENT, userId INTEGER NOT NULL, time TEXT NOT NULL, image_hash_sha256 TEXT NOT NULL DEFAULT '',
    is_deleted INTEGER NOT NULL DEFAULT 0, adminViewMode INTEGER NOT NULL DEFAULT 0, viewMode INTEGER NOT NULL DEFAULT 0)`,
).run()
await CORE.prepare("CREATE TABLE ip_bindings (ip TEXT NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY (ip, user_id))").run()
await CORE.prepare("CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL COLLATE NOCASE UNIQUE)").run()
await CORE.prepare(
  "CREATE TABLE work_tags (tag_id INTEGER NOT NULL, work_id INTEGER NOT NULL, is_deleted INTEGER DEFAULT 0, user_id INTEGER NOT NULL, PRIMARY KEY (tag_id, work_id))",
).run()

const campaign = CAMPAIGNS[0]
const tagId = Number((await CORE.prepare("INSERT INTO tags(name) VALUES (?)").bind(campaign.tag).run()).meta.last_row_id)
const otherTag = Number((await CORE.prepare("INSERT INTO tags(name) VALUES ('ふつうのタグ')").run()).meta.last_row_id)

const start = Math.floor(Date.parse(`${campaign.startTime}Z`) / 1000) - 9 * 3600
const end = Math.floor(Date.parse(`${campaign.endTime}Z`) / 1000) - 9 * 3600
const hours = (n: number) => n * 3600
let hashCounter = 0
const post = async (userId: string, at: number, extra: Partial<{ hash: string; view: number; tag: number }> = {}) => {
  const id = Number(
    (
      await CORE.prepare("INSERT INTO works(userId, time, image_hash_sha256, viewMode) VALUES (?, ?, ?, ?)")
        .bind(Number(userId), toWorkTime(at), extra.hash ?? `h${hashCounter++}`, extra.view ?? 0)
        .run()
    ).meta.last_row_id,
  )
  await CORE.prepare("INSERT INTO work_tags(tag_id, work_id, user_id) VALUES (?, ?, ?)").bind(extra.tag ?? tagId, id, Number(userId)).run()
  return id
}
const free = async (userId: string) =>
  Number((await db.queryOne<any>("SELECT free_balance FROM coin_balances WHERE user_id = $1", [userId]))?.free_balance ?? 0)
const run = (now: number) => runCampaignJob({ db, core: CORE, now })

let failed = 0
const test = async (name: string, fn: () => Promise<void>) => {
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}`)
    console.log(error)
  }
}

await test("期間前の投稿・ほかのタグ・非公開には付けない", async () => {
  await post("100", start - hours(3))
  await post("101", start + hours(1), { tag: otherTag })
  await post("102", start + hours(1), { view: 2 })
  await run(start + hours(5))
  assert.equal(await free("100"), 0)
  assert.equal(await free("101"), 0)
  assert.equal(await free("102"), 0)
})

await test("タグ付きの公開の作品に、1 時間たってから期限なしのフリーコインを 1 人 1 回", async () => {
  const at = start + hours(10)
  await post("200", at)
  await run(at + 600)
  assert.equal(await free("200"), 0, "1 時間たつまでは付けない")
  await run(at + hours(2))
  assert.equal(await free("200"), campaign.entryCoins)
  const lot = await db.queryOne<any>("SELECT expires_at FROM coin_lots WHERE user_id = '200' AND coin_type = 'FREE'")
  assert.equal(lot.expires_at, null)
  await post("200", at + hours(3))
  await run(at + hours(6))
  assert.equal(await free("200"), campaign.entryCoins, "2 作品目では増えない")
  const event = await db.queryOne<any>("SELECT message FROM coin_pending_events WHERE user_id = '200'")
  assert.match(event.message, /期限なし/)
})

await test("同じ人の前の作品と同じ画像は付けず、別の作品を出せば付く", async () => {
  const at = start + hours(20)
  await CORE.prepare("INSERT INTO works(userId, time, image_hash_sha256) VALUES (300, ?, 'same')").bind(toWorkTime(at - hours(48))).run()
  await post("300", at, { hash: "same" })
  await run(at + hours(2))
  assert.equal(await free("300"), 0)
  await post("300", at + hours(3))
  await run(at + hours(5))
  assert.equal(await free("300"), campaign.entryCoins)
})

await test("ぴくたーちゃんは対象外", async () => {
  await post("22024", start + hours(30))
  await run(start + hours(32))
  assert.equal(await free("22024"), 0)
})

await test("抽選は期間が終わるまでできず、終わったら参加者から選んで二重に付けない", async () => {
  for (let i = 0; i < 15; i++) await post(String(400 + i), end - hours(5) + i)
  await run(end - hours(2))
  assert.deepEqual(await drawCampaignLottery({ db, core: CORE, campaign, now: end - 60 }), { error: "campaign_not_ended" })
  const dry = await drawCampaignLottery({ db, core: CORE, campaign, now: end + 60, dryRun: true })
  assert.equal(dry.candidates, 17)
  const result = await drawCampaignLottery({ db, core: CORE, campaign, now: end + 60 })
  assert.equal(result.winners.length, campaign.lotteryWinners)
  for (const winner of result.winners) assert.equal(await free(winner.userId), campaign.entryCoins + campaign.lotteryCoins)
  const again = await drawCampaignLottery({ db, core: CORE, campaign, now: end + 120 })
  assert.equal(again.winners.length, 0)
  const total = await db.queryOne<any>("SELECT count(*) AS n FROM campaign_winners")
  assert.equal(Number(total.n), campaign.lotteryWinners)
})

await test("期間が終わって 2 時間あとからは何も読まない", async () => {
  await post("500", end - hours(1))
  assert.deepEqual(await run(end + hours(5)), { checked: 0, granted: 0, skipped: 0 })
})

process.exit(failed > 0 ? 1 : 0)
