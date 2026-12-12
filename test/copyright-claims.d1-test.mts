// 著作権の申請窓口（受付・自動の本人確認・公開停止・異議申し立て・復元）をテスト用の D1 で確かめる
import assert from "node:assert/strict"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const cc = await import(`${API}/lib/copyright-claims.ts`)
import { createTestD1 } from "./d1.mts"

const d1 = await createTestD1()
const db = d1.db
let NOW = 1_796_000_000 // 2026-12-01 前後
const mails: { to: string; subject: string; body: string }[] = []
let civitai: Record<string, any> = {}
const deps = () => ({
  db,
  now: NOW,
  mail: async (to: string, subject: string, body: string) => (mails.push({ to, subject, body }), true),
  activity: null,
  fetch: (async (url: string) => {
    const m = /api\/v1\/models\/(\d+)/.exec(String(url))
    const entry = m ? civitai[m[1]] : null
    if (!entry) return new Response("not found", { status: 404 })
    return new Response(JSON.stringify(entry), { status: 200 })
  }) as typeof fetch,
})

let seq = 0
const insertModel = async (m: Record<string, unknown>) => {
  const n = ++seq
  const row = {
    id: `c${String(n).padStart(11, "0")}`, user_id: "100", kind: "LORA", name: `model ${n}`, description: "", base_model: "SDXL",
    trigger_words: "", recommended_weight: 0.8, rating: "G", tags: "[]", sample_image_urls: "[]", sha256: String(n).padStart(64, "0"),
    size_bytes: 1000, r2_key: `models/c${n}.safetensors`, status: "READY", use_count: 0, created_at: NOW - n, updated_at: NOW,
    source_url: `https://civitai.com/models/${1000 + n}?modelVersionId=${n}`, source_creator: "AuthorX", ...m,
  }
  const keys = Object.keys(row)
  await db.execute(`INSERT INTO user_models (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row))
  return row.id as string
}
const statusOf = async (id: string) => (await db.queryOne<{ status: string }>("SELECT status FROM user_models WHERE id = $1", [id]))!.status

const input = (over: Record<string, unknown>) => ({
  name: "Author X", email: "x@example.com", role: "owner", workDescription: "My LoRA", targetUrls: ["https://www.aipictors.com/models/u/zzz"],
  proofUrls: ["https://civitai.com/models/9001"], description: "これは私のモデルです", signature: "Author X", statements: ["good_faith", "accurate", "authorized"], locale: "ja", ...over,
})

// 検証
await assert.rejects(cc.createCopyrightNotice(deps(), input({ statements: ["good_faith"] }), { ip: "1.1.1.1" }), /宣誓/)
await assert.rejects(cc.createCopyrightNotice(deps(), input({ targetUrls: ["https://example.com/x"] }), { ip: "1.1.1.1" }), /Aipictors/)
await assert.rejects(cc.createCopyrightNotice(deps(), input({ email: "bad" }), { ip: "1.1.1.1" }), /メール/)
const honey = await cc.createCopyrightNotice(deps(), input({ website: "http://spam" }), { ip: "9.9.9.9" })
assert.equal(honey.accepted, true)
assert.equal(Number((await db.queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM copyright_claims"))!.n), 0)

// 自動確認 → 公開停止
const target = await insertModel({ user_id: "100" })
const url = `https://www.aipictors.com/models/u/${target}`
const a = await cc.createCopyrightNotice(deps(), input({ targetUrls: [url] }), { ip: "1.1.1.1" })
assert.match(a.caseNo, /^CR-\d{8}-[A-Z2-9]{6}$/)
assert.equal(mails.length, 1)
assert.match(mails[0].subject, new RegExp(a.caseNo))
// 受付番号がまだない → verifying
civitai["9001"] = { creator: { username: "authorx" }, description: "my page", name: "x" }
let res = await cc.processPendingCopyrightClaims(deps())
assert.equal(res.checked, 1)
assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM copyright_claims WHERE case_no = $1", [a.caseNo]))!.status, "verifying")
assert.equal(await statusOf(target), "READY")
// 受付番号が書かれた → 作者名が一致 → 停止
civitai["9001"].description = `hello ${a.caseNo.toLowerCase()}`
res = await cc.processPendingCopyrightClaims(deps())
assert.equal(res.actioned, 1)
assert.equal(await statusOf(target), "DISABLED")
assert.equal((await db.queryOne<{ disabled_reason: string }>("SELECT disabled_reason FROM user_models WHERE id = $1", [target]))!.disabled_reason, `copyright:${a.caseNo}`)
assert.equal(mails.length, 2)

// 作者名が違う → 運営の確認待ち
const t2 = await insertModel({ source_creator: "SomeoneElse" })
const b = await cc.createCopyrightNotice(deps(), input({ targetUrls: [`https://www.aipictors.com/models/u/${t2}`], email: "y@example.com" }), { ip: "2.2.2.2" })
civitai["9001"].description = `${b.caseNo}`
await cc.processPendingCopyrightClaims(deps())
assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM copyright_claims WHERE case_no = $1", [b.caseNo]))!.status, "needs_staff")
assert.equal(await statusOf(t2), "READY")

// 代理人・モデル以外の対象は運営へ
const c = await cc.createCopyrightNotice(deps(), input({ role: "agent", rightsHolderName: "Corp", targetUrls: [url], email: "z@example.com" }), { ip: "3.3.3.3" })
const w = await cc.createCopyrightNotice(deps(), input({ targetUrls: ["https://www.aipictors.com/posts/123"], email: "w@example.com" }), { ip: "4.4.4.4" })
await cc.processPendingCopyrightClaims(deps())
for (const no of [c.caseNo, w.caseNo]) assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM copyright_claims WHERE case_no = $1", [no]))!.status, "needs_staff")

// 待ちすぎ → 運営へ
const t3 = await insertModel({})
const d = await cc.createCopyrightNotice(deps(), input({ targetUrls: [`https://www.aipictors.com/models/u/${t3}`], email: "d@example.com" }), { ip: "5.5.5.5" })
civitai["9001"].description = "nothing"
await cc.processPendingCopyrightClaims(deps())
NOW += cc.VERIFY_WAIT_SECONDS + 10
await cc.processPendingCopyrightClaims(deps())
assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM copyright_claims WHERE case_no = $1", [d.caseNo]))!.status, "needs_staff")

// 異議申し立て: ログイン必須・自分のモデルだけ
const counterIn = { caseNo: a.caseNo, name: "Uploader", email: "u@example.com", description: "許諾を得ています", workDescription: "作者の許諾メールがあります", signature: "Uploader", statements: ["good_faith", "accurate", "consent"], locale: "ja" }
await assert.rejects(cc.createCopyrightCounter(deps(), counterIn, { ip: "6.6.6.6", userId: null }), /ログイン/)
await assert.rejects(cc.createCopyrightCounter(deps(), counterIn, { ip: "6.6.6.6", userId: "999" }), /含まれていません/)
const before = mails.length
const counter = await cc.createCopyrightCounter(deps(), counterIn, { ip: "6.6.6.6", userId: "100" })
assert.match(counter.caseNo, /^CN-/)
assert.equal(mails.length, before + 2) // 異議の申立人と元の申立人
assert.equal(mails.at(-1)!.to, "x@example.com")
await assert.rejects(cc.createCopyrightCounter(deps(), counterIn, { ip: "6.6.6.6", userId: "100" }), /すでに/)
assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM copyright_claims WHERE case_no = $1", [a.caseNo]))!.status, "counter_filed")

// 15 営業日（土日を除く）
const start = Date.UTC(2026, 11, 14, 3) / 1000 // 2026-12-14 月曜 12:00 JST
const end = new Date((cc.addBusinessDays(start, 15) + 9 * 3600) * 1000)
assert.equal(end.toISOString().slice(0, 10), "2027-01-04") // 月曜から 15 営業日後は 3 週後の月曜

// 期限前は復元されない、期限後は一覧に出る。法的手続きの連絡があれば出ない
assert.equal((await cc.listDueCounters(db, NOW)).length, 0)
const due = (await db.queryOne<{ deadline_at: number }>("SELECT deadline_at FROM copyright_claims WHERE case_no = $1", [counter.caseNo]))!.deadline_at
assert.equal((await cc.listDueCounters(db, due + 1)).length, 1)
await cc.applyCopyrightAction(deps(), a.caseNo, { action: "legal_action", note: "訴訟の連絡" }, "staff:1")
assert.equal((await cc.listDueCounters(db, due + 1)).length, 0)

// 復元（法的手続きなし想定で別の経路: 運営の restore）
const out = await cc.applyCopyrightAction(deps(), counter.caseNo, { action: "restore", note: "期限到来" }, "auto:deadline")
assert.equal(out.restored, 1)
assert.equal(await statusOf(target), "READY")
assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM copyright_claims WHERE case_no = $1", [counter.caseNo]))!.status, "restored")

// 運営の停止と却下、一覧・詳細
await cc.applyCopyrightAction(deps(), b.caseNo, { action: "suspend", note: "確認済み" }, "staff:1")
assert.equal(await statusOf(t2), "DISABLED")
await cc.applyCopyrightAction(deps(), w.caseNo, { action: "reject", note: "対象外", message: "対象を確認できませんでした" }, "staff:1")
assert.equal(mails.at(-1)!.to, "w@example.com")
const list = await cc.listCopyrightClaims(db, { status: "needs_staff" })
assert.ok(list.claims.length >= 2)
const detail = await cc.getCopyrightClaim(db, a.caseNo)
assert.equal(detail.models.length, 1)
assert.ok(detail.events.length >= 3)

// 回数制限
const ip = "7.7.7.7"
for (let i = 0; i < 3; i += 1) await cc.createCopyrightNotice(deps(), input({ email: `r${i}@example.com`, targetUrls: [url] }), { ip })
await assert.rejects(cc.createCopyrightNotice(deps(), input({ email: "r9@example.com", targetUrls: [url] }), { ip }), /しばらく/)
for (let i = 0; i < 5; i += 1) await cc.createCopyrightNotice(deps(), input({ email: "same@example.com", targetUrls: [url] }), { ip: `8.8.8.${i}` }).catch(() => null)
await assert.rejects(cc.createCopyrightNotice(deps(), input({ email: "same@example.com", targetUrls: [url] }), { ip: "8.8.8.99" }), /メールアドレス/)

console.log("copyright-claims ok")
await d1.dispose()
