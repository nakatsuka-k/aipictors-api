// みんなのモデルの年齢区分の下限（語・Civitai の区分・画像の判定・通報）を、テスト用の D1 で確かめる
import assert from "node:assert/strict"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const um = await import(`${API}/lib/user-models.ts`)
const imports = await import(`${API}/lib/user-model-imports.ts`)
const { checkPendingUserModelRatings, judgeUserModelImages } = await import(`${API}/lib/user-model-rating-check.ts`)

import { createTestD1 } from "./d1.mts"
const d1 = await createTestD1()
const db = d1.db
const NOW = 1_796_000_000

let seq = 0
const insertModel = async (m: Record<string, unknown>) => {
  const n = ++seq
  const row = {
    id: `m${String(n).padStart(11, "0")}`, user_id: "100", kind: "LORA", name: `model ${n}`, description: "", base_model: "SDXL",
    trigger_words: "", recommended_weight: 0.8, rating: "G", tags: "[]", thumbnail_url: `https://files.aipictors.com/t${n}`,
    sample_image_urls: "[]", sha256: String(n).padStart(64, "0"), size_bytes: 1000, r2_key: `models/${n}.safetensors`, status: "READY",
    use_count: 0, created_at: NOW - n, updated_at: NOW, ...m,
  }
  const keys = Object.keys(row)
  await db.execute(`INSERT INTO user_models (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row))
  return row.id as string
}
const getModel = (id: string) => db.queryOne("SELECT * FROM user_models WHERE id = $1", [id]) as Promise<any>

// 登録者へのお知らせの書き込み先（aipictors-system の activity の代わり）
const notices: Array<{ userId: number; message: string }> = []
const activity = {
  prepare: () => ({
    bind: (userId: number, message: string) => ({
      run: async () => {
        notices.push({ userId, message })
      },
    }),
  }),
} as any

// ---- 語 ----
{
  const floor = um.textRatingFloor
  assert.equal(floor({ name: "tentacles breast sucking V1", tags: ["concept"], triggerWords: "tentacles" }), "R18")
  assert.equal(floor({ name: "制服のLoRA", tags: ["エロ"], triggerWords: "" }), "R18")
  assert.equal(floor({ name: "style", tags: [], triggerWords: "score_9, sex_from_behind" }), "R18")
  assert.equal(floor({ name: "guro style", tags: [], triggerWords: "" }), "R18G")
  // 別の意味の語・一般向けのモデルによくある語では上げない
  for (const name of ["ピエロの衣装", "Sussex landscape", "Sexy bikini girl", "淫魔のコスチューム", "挿入歌のジャケット風", "Grape Pie", "analog film style", "WAI-NSFW-illustrious"]) {
    assert.equal(floor({ name, tags: ["nsfw", "anime"], triggerWords: "masterpiece" }), null, name)
  }
}

// ---- Civitai の区分 ----
{
  const floor = um.civitaiRatingFloor
  const images = (levels: number[]) => levels.map((nsfwLevel) => ({ nsfwLevel }))
  // 作例がすべて XXX（モデルの nsfw フラグは false）: 通報のあったモデルと同じ
  assert.equal(floor({ model: { nsfwLevel: 16 }, version: { nsfwLevel: 16, images: images([16, 16, 16]) } }), "R18")
  assert.equal(floor({ model: {}, version: { images: images([8, 4, 16]) } }), "R15")
  // 全年齢の作例が 1 枚でもあれば、一般向けのモデルとして扱う（露骨な作例が混じっていても）
  assert.equal(floor({ model: { nsfwLevel: 31 }, version: { images: images([1, 2, 4, 16, 16]) } }), null)
  assert.equal(floor({ model: { nsfwLevel: 31 }, version: { images: images([2, 4, 16]) } }), null)
  // 作例が無いときは足し合わせたビットで見る
  assert.equal(floor({ model: { nsfwLevel: 24 }, version: { images: [] } }), "R18")
  assert.equal(floor({ model: { nsfwLevel: 28 }, version: {} }), "R18")
  assert.equal(floor({ model: { nsfwLevel: 4 }, version: {} }), "R15")
  assert.equal(floor({ model: { nsfwLevel: 29 }, version: {} }), null)
  assert.equal(floor({ model: {}, version: {} }), null)
}

// ---- 取り込みの下書き: 作例がすべて XXX のモデルは R-18 が下限になる ----
{
  const file = { name: "a.safetensors", sizeKB: 100, type: "Model", primary: true, hashes: { SHA256: "a".repeat(64) }, downloadUrl: "https://civitai.com/api/download/models/1" }
  const explicit = imports.buildImportPlan(
    { id: 1, name: "tentacles", type: "LORA", nsfw: false, nsfwLevel: 16, tags: ["concept"] },
    { id: 2, name: "V1", baseModel: "Illustrious", files: [file], images: [{ url: "https://image.civitai.com/x/a.jpeg", nsfwLevel: 16 }] },
  )
  assert.equal(explicit.rating, "R18")
  assert.equal(explicit.minRating, "R18")
  assert.equal(explicit.minRatingReason, "civitai")
  assert.equal(explicit.thumbnailUrl, null)
  // nsfw フラグだけのモデル（一般向けのチェックポイントに多い）は R-18 を勧めるが、下限にはしない
  const general = imports.buildImportPlan(
    { id: 3, name: "general mix", type: "Checkpoint", nsfw: true, nsfwLevel: 31, tags: ["nsfw"] },
    { id: 4, name: "v1", baseModel: "Illustrious", files: [file], images: [{ url: "https://image.civitai.com/x/b.jpeg", nsfwLevel: 1 }, { url: "https://image.civitai.com/x/c.jpeg", nsfwLevel: 16 }] },
  )
  assert.equal(general.rating, "R18")
  assert.equal(general.minRating, null)
}

// ---- 編集: 下限より下げられない。R-18 の語を入れたらその場で上がる ----
{
  const id = await insertModel({ rating: "R18", min_rating: "R18", min_rating_reason: "civitai" })
  const lowered = await um.updateUserModel(db, id, { userId: "100", rating: "G", description: "直した" }, NOW)
  assert.equal(lowered.rating, "R18")
  assert.equal(lowered.minRating, "R18")
  assert.equal(lowered.description, "直した")
  assert.equal((await um.updateUserModel(db, id, { userId: "100", rating: "R18G" }, NOW)).rating, "R18G")

  const plain = await insertModel({})
  assert.equal((await um.updateUserModel(db, plain, { userId: "100", rating: "R15" }, NOW)).rating, "R15")
  assert.equal((await um.updateUserModel(db, plain, { userId: "100", rating: "G" }, NOW)).rating, "G")
  const renamed = await um.updateUserModel(db, plain, { userId: "100", name: "中出しLoRA", rating: "G" }, NOW)
  assert.equal(renamed.rating, "R18")
  assert.equal(renamed.minRating, "R18")
  assert.equal((await getModel(plain)).min_rating_reason, "text")
  // 名前を戻しても、下限は残る（運営が外す）
  assert.equal((await um.updateUserModel(db, plain, { userId: "100", name: "ふつうのLoRA", rating: "G" }, NOW)).rating, "R18")
}

// ---- 画像の判定の結果のまとめ ----
{
  assert.deepEqual(judgeUserModelImages([{ url: "a", level: "G" }, { url: "b", level: "R15" }]), { level: "R15", needMosaic: false, failed: 0 })
  assert.deepEqual(judgeUserModelImages([{ url: "a", level: "R18", needMosaic: true }, { url: "b", error: "x" }]), { level: "R18", needMosaic: true, failed: 1 })
  assert.deepEqual(judgeUserModelImages([{ url: "a", level: "G" }]), { level: null, needMosaic: false, failed: 0 })
}

// ---- 5 分ごとの確認 ----
{
  await db.execute("UPDATE user_models SET rating_checked_images = COALESCE(thumbnail_url, '') || char(10) || sample_image_urls")
  const explicitThumb = await insertModel({ name: "thumb only" })
  const civitaiOnly = await insertModel({
    name: "civitai explicit", thumbnail_url: "https://image.civitai.com/x/width=450/a.jpeg", source_url: "https://civitai.com/models/10?modelVersionId=11",
  })
  const clean = await insertModel({ name: "clean", sample_image_urls: JSON.stringify(["https://files.aipictors.com/s1", "https://image.civitai.com/x/b.jpeg"]) })
  const locked = await insertModel({ name: "sex", rating: "G", min_rating: "G", min_rating_reason: "admin" })
  const asked: string[][] = []
  const deps = {
    db,
    now: NOW + 10,
    activity,
    classify: async (urls: string[]) => {
      asked.push(urls)
      return { images: urls.map((url) => (url === (`https://files.aipictors.com/t${seq - 3}`) ? { url, level: "R18", needMosaic: true, scores: { explicit: 0.9 } } : { url, level: "G" })) }
    },
    source: {
      fetch: async (input: string) =>
        input.endsWith("/models/10")
          ? new Response(JSON.stringify({ id: 10, nsfw: false, nsfwLevel: 16, modelVersions: [{ id: 11, images: [{ nsfwLevel: 16 }, { nsfwLevel: 8 }] }] }))
          : new Response("{}", { status: 404 }),
    },
  }
  // preview は何も書かずに、どう判定されるかだけ返す
  // （見終わったモデルも含めて全部見る。運営が決めた区分のモデルは出さない）
  const dry = await checkPendingUserModelRatings(deps, 50, { preview: true })
  assert.equal(dry.checked, 6)
  assert.deepEqual(
    dry.previews.filter((p: any) => ["clean", "civitai explicit", "thumb only"].includes(p.name)).map((p: any) => [p.name, p.floor, p.reason, p.wouldRaise]),
    [["thumb only", "R18", "image", true], ["civitai explicit", "R18", "civitai", true], ["clean", null, null, false]],
  )
  assert.equal((await checkPendingUserModelRatings(deps, 50, { preview: true, offset: 5 })).checked, 1)
  assert.equal((await getModel(explicitThumb)).rating, "G")
  assert.equal((await getModel(explicitThumb)).rating_checked_images, null)
  assert.equal(notices.length, 0)
  asked.length = 0

  const first = await checkPendingUserModelRatings(deps, 10)
  assert.deepEqual(first, { checked: 4, raised: 2, pending: 0 })
  // サイトの画像だけ判定サーバーに渡す（Civitai の画像は渡さない）
  assert.deepEqual(asked.map((urls) => urls.length).sort(), [1, 2])
  assert.ok(asked.flat().every((url) => url.startsWith("https://files.aipictors.com/")))

  const thumb = await getModel(explicitThumb)
  assert.equal(thumb.rating, "R18")
  assert.equal(thumb.min_rating, "R18")
  assert.equal(thumb.min_rating_reason, "image")
  assert.equal(JSON.parse(thumb.rating_check_result).needMosaic, true)
  const civitai = await getModel(civitaiOnly)
  assert.equal(civitai.rating, "R18")
  assert.equal(civitai.min_rating_reason, "civitai")
  assert.equal((await getModel(clean)).rating, "G")
  assert.equal((await getModel(clean)).min_rating, null)
  // 運営が決めた区分は、語が当てはまっても変えない
  assert.equal((await getModel(locked)).rating, "G")
  // 登録者に知らせる（区分が上がったモデルだけ）
  assert.equal(notices.length, 2)
  assert.ok(notices.every((n) => n.userId === 100 && n.message.includes("R-18") && /\/models\/u\/m\d+$/.test(n.message)))

  // 見終わったモデルはもう見ない。サムネイルが変わったらもう一度見る
  assert.deepEqual(await checkPendingUserModelRatings(deps, 10), { checked: 0, raised: 0, pending: 0 })
  await um.updateUserModel(db, clean, { userId: "100", thumbnailUrl: "https://files.aipictors.com/new" }, NOW + 20)
  assert.deepEqual(await checkPendingUserModelRatings(deps, 10), { checked: 1, raised: 0, pending: 0 })

  // 判定サーバーが落ちているときは印を付けず、次の回に回す
  await um.updateUserModel(db, clean, { userId: "100", thumbnailUrl: "https://files.aipictors.com/new2" }, NOW + 30)
  const down = await checkPendingUserModelRatings({ ...deps, classify: async () => { throw new Error("tagger 503") } }, 10)
  assert.deepEqual(down, { checked: 0, raised: 0, pending: 1 })
  assert.deepEqual(await checkPendingUserModelRatings(deps, 10), { checked: 1, raised: 0, pending: 0 })
}

// ---- 通報 ----
{
  notices.length = 0
  // 区分の通報 2 人で R-18 になる（1 人目では変わらないが、画像の判定をやり直す印が付く）
  const id = await insertModel({ name: "reported", user_id: "200", rating_checked_images: "done" })
  const one = await um.reportUserModel(db, id, { userId: "r1", reason: "WRONG_RATING", detail: "R18 相当" }, NOW + 40, { activity })
  assert.equal(one.ratingRaisedTo, null)
  assert.equal((await getModel(id)).rating, "G")
  assert.equal((await getModel(id)).rating_checked_images, null)
  const two = await um.reportUserModel(db, id, { userId: "r2", reason: "WRONG_RATING" }, NOW + 41, { activity })
  assert.equal(two.ratingRaisedTo, "R18")
  assert.equal(two.openReports, 0)
  const row = await getModel(id)
  assert.equal(row.rating, "R18")
  assert.equal(row.min_rating, "R18")
  assert.equal(row.min_rating_reason, "report: 2")
  assert.equal(row.status, "READY")
  assert.equal(notices.length, 1)
  assert.equal(notices[0].userId, 200)
  assert.ok(!notices[0].message.includes("通報"))
  // 登録者は全年齢に戻せない
  assert.equal((await um.updateUserModel(db, id, { userId: "200", rating: "G" }, NOW + 42)).rating, "R18")

  // 同じ人が 2 回通報しても 1 人と数える。区分と関係ない通報では区分は変わらない
  const other = await insertModel({ name: "other", rating_checked_images: "done" })
  await um.reportUserModel(db, other, { userId: "r1", reason: "WRONG_RATING" }, NOW + 50, { activity })
  await um.reportUserModel(db, other, { userId: "r1", reason: "WRONG_RATING" }, NOW + 51, { activity })
  await um.reportUserModel(db, other, { userId: "r2", reason: "BROKEN" }, NOW + 52, { activity })
  await um.reportUserModel(db, other, { userId: "r3", reason: "SPAM" }, NOW + 53, { activity })
  assert.equal((await getModel(other)).rating, "G")

  // 名前に R-18 の語があるモデルは、1 人の通報でその場で上がる
  const named = await insertModel({ name: "blowjob lora", rating_checked_images: "done" })
  assert.equal((await um.reportUserModel(db, named, { userId: "r1", reason: "ILLEGAL" }, NOW + 60, { activity })).ratingRaisedTo, "R18")
  assert.equal((await getModel(named)).min_rating_reason, "text")

  // 運営が決めた区分は通報で変わらない。決定を外すと自動の判定に戻る
  const admin = await um.setUserModelRatingByAdmin(db, other, { rating: "R15" }, NOW + 70)
  assert.equal(admin.rating, "R15")
  assert.equal(admin.minRating, "R15")
  await um.reportUserModel(db, other, { userId: "r4", reason: "WRONG_RATING" }, NOW + 71, { activity })
  await um.reportUserModel(db, other, { userId: "r5", reason: "WRONG_RATING" }, NOW + 72, { activity })
  assert.equal((await getModel(other)).rating, "R15")
  assert.equal((await um.updateUserModel(db, other, { userId: "100", rating: "G" }, NOW + 73)).rating, "R15")
  const unlocked = await um.setUserModelRatingByAdmin(db, other, { unlock: true }, NOW + 74)
  assert.equal(unlocked.minRating, null)
  assert.equal((await getModel(other)).rating_checked_images, null)
  await assert.rejects(() => um.setUserModelRatingByAdmin(db, other, { rating: "X" }, NOW + 75))
}

await d1.dispose()
console.log("ok user-model-rating-guard")
