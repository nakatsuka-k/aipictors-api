// 3Dスタジオの「AIで構図」: 一覧の確認・答えの丸め・1 日の上限・失敗したときは数えない
import assert from "node:assert/strict"
import { Hono } from "hono"
import { createTestD1 } from "./d1.mts"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const { studioRoutes } = await import(`${API}/routes/studio-compose.ts`)
const { sanitizeStudioComposeBlueprint, parseStudioComposeCatalog, buildStudioComposeSchema, STUDIO_COMPOSE_MODEL, studioComposeSettings } =
  await import(`${API}/lib/studio-compose.ts`)
const coins = await import(`${API}/lib/coins.ts`)

const catalog = {
  characters: [{ id: "doll", note: "female mannequin" }, { id: "doll-male", note: "male mannequin" }],
  poses: [{ id: "stand", note: "standing" }, { id: "chair", note: "sitting on a chair" }],
  objects: [{ id: "chair", note: "chair (seat)" }, { id: "desk", note: "desk" }],
  templates: [{ id: "classroom", note: "classroom" }],
}

// 一覧: 形の悪いものは受け付けない
assert.equal(parseStudioComposeCatalog(null), null)
assert.equal(parseStudioComposeCatalog({ ...catalog, poses: [{ id: "Bad Id", note: "" }] }), null)
assert.equal(parseStudioComposeCatalog({ ...catalog, objects: [] }), null)
// 追加の素材の id は「カテゴリ/名前」
assert.equal(parseStudioComposeCatalog({ ...catalog, objects: [{ id: "animal/cat", note: "cat" }] })?.objects[0].id, "animal/cat")
assert.equal(parseStudioComposeCatalog({ ...catalog, objects: [{ id: "animal/cat/x", note: "" }] }), null)
assert.deepEqual(parseStudioComposeCatalog(catalog)?.objects.map((item) => item.id), ["chair", "desk"])

// スキーマの enum は一覧の id
const schema = buildStudioComposeSchema(catalog)
assert.deepEqual(schema.properties.objects.items.properties.id.enum, ["chair", "desk"])
assert.deepEqual(schema.properties.template.enum, ["none", "classroom"])
assert.equal(STUDIO_COMPOSE_MODEL, "gemini-3.1-flash-lite")

// 丸め: 知らない id は落とし、座る家具の番号を付け直し、範囲外は丸める
const cleaned = sanitizeStudioComposeBlueprint(
  {
    template: "space-station",
    sceneTags: "classroom, sunset",
    sceneJa: "夕方の教室",
    objects: [
      { id: "piano", x: 0, y: 0, z: 0, rotation: 0, scale: 1, inFrame: true },
      { id: "chair", x: 9, y: -1, z: -9, rotation: 0, scale: 5, inFrame: false },
    ],
    people: [
      { model: "robot", gender: "x", pose: "fly", x: 0, z: 0, facing: 0, lift: 0, sitOn: 1, tags: "smile", poseTags: "arms up,\n one leg " },
      { model: "doll-male", gender: "boy", pose: "stand", x: 1, z: 0, facing: 30, lift: 0, sitOn: 0, tags: "" },
    ],
    camera: { angle: "drone", shot: "face", azimuth: 400, subject: 7 },
  },
  catalog,
)
assert.equal(cleaned.template, "none")
assert.deepEqual(cleaned.objects, [{ id: "chair", x: 2.5, y: 0, z: -2.1, rotation: 0, scale: 2, inFrame: false }])
assert.equal(cleaned.people[0].model, "doll")
assert.equal(cleaned.people[0].pose, "stand")
assert.equal(cleaned.people[0].gender, "girl")
assert.equal(cleaned.people[0].poseTags, "arms up, one leg", "ポーズの説明タグは 1 行にして残す（ポーズ集から選ぶのに使う）")
assert.equal(cleaned.people[1].poseTags, "", "無ければ空")
assert.equal(cleaned.people[0].sitOn, 0, "落とした物のぶん番号を詰める")
assert.equal(cleaned.people[1].sitOn, -1, "落とした物を指していたら座らない")
assert.deepEqual(cleaned.camera, { angle: "eye", shot: "face", azimuth: 180, subject: -1 })
// 人がいなければ 1 人立たせる
assert.equal(sanitizeStudioComposeBlueprint({}, catalog).people.length, 1)

// ルート: Gemini の代わり
const d1 = await createTestD1()
const env = { DB: d1.DB, GENLOG: d1.GENLOG, INTERNAL_API_TOKEN: "internal", GEMINI_API_KEY: "dummy" }
const app = new Hono()
app.route("/internal/studio", studioRoutes)
let geminiOk = true
let geminiPeople: unknown[] | null = null
let lastGeminiBody: any = null
const realFetch = globalThis.fetch
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  if (String(url).includes("generativelanguage.googleapis.com")) {
    assert.ok(String(url).includes("/models/gemini-3.1-flash-lite:generateContent"))
    lastGeminiBody = JSON.parse(String(init?.body))
    if (!geminiOk) return new Response("overloaded", { status: 503 })
    return Response.json({
      candidates: [
        {
          content: {
            parts: [
              {
                text: JSON.stringify({
                  template: "classroom",
                  sceneTags: "classroom",
                  sceneJa: "教室",
                  objects: [{ id: "chair", x: 0, y: 0, z: 0, rotation: 0, scale: 1, inFrame: true }],
                  people: geminiPeople ?? [{ model: "doll", gender: "girl", pose: "chair", x: 0, z: 0, facing: 0, lift: 0, sitOn: 0, tags: "smile" }],
                  camera: { angle: "high", shot: "knee", azimuth: 10, subject: 0 },
                }),
              },
            ],
          },
        },
      ],
      usageMetadata: { promptTokenCount: 2100, candidatesTokenCount: 300 },
    })
  }
  return realFetch(url as string, init)
}) as typeof fetch

const post = async (body: Record<string, unknown>) => {
  const res = await app.request(
    "/internal/studio/compose",
    { method: "POST", headers: { authorization: "Bearer internal", "content-type": "application/json" }, body: JSON.stringify(body) },
    env,
  )
  return { status: res.status, json: (await res.json()) as any }
}

const ledger = (u: string) =>
  d1.db.query(`SELECT coin_type, delta, kind, reason, source FROM coin_ledger WHERE user_id = $1 AND kind <> 'DAILY_GRANT' ORDER BY id`, [u])
const balance = async (u: string) => (await coins.getCoinSummary(d1.db, u, {})).totalBalance
const usageOf = async (u: string) => {
  const res = await app.request(`/internal/studio/compose/usage/${u}`, { headers: { authorization: "Bearer internal" } }, env)
  return ((await res.json()) as any).data
}

try {
  assert.deepEqual(studioComposeSettings, { costCoins: 3, dailyLimitByPlan: { FREE: 5, LITE: 20, STANDARD: 40, PREMIUM: 80 } })
  assert.equal((await post({ userId: "u1", text: "", catalog })).status, 400)
  assert.equal((await post({ userId: "u1", text: "あ".repeat(301), catalog })).status, 400)
  assert.equal((await post({ userId: "u1", text: "教室", catalog: {} })).status, 400)

  // コインが無ければ 402、回数は数えない（その日の日次コインを受け取ってから全部使っておく）
  await coins.consumeCoins({ db: d1.db, userId: "poor", amount: 1, reason: "test" })
  const rest = await balance("poor")
  if (rest > 0) await coins.consumeCoins({ db: d1.db, userId: "poor", amount: rest, reason: "test" })
  assert.equal(await balance("poor"), 0)
  const poor = await post({ userId: "poor", text: "教室", catalog })
  assert.equal(poor.status, 402)
  assert.equal(poor.json.code, "coins")
  assert.equal((await usageOf("poor")).used, 0)

  // プレミアムコイン 10 枚（フリーは日次の付与だけ。無料プランの日次は 0 のことがあるので、プレミアムで確かめる）
  await coins.grantCoins({ db: d1.db, userId: "u1", freeCoins: 0, premiumCoins: 10, kind: "GRANT", reason: "test", now: Math.floor(Date.now() / 1000) })
  // 消費のときに今日の日次コインが付くので、先に 1 枚使って付けておく
  await coins.consumeCoins({ db: d1.db, userId: "u1", amount: 1, reason: "test", source: "test" })
  const before = await balance("u1")
  const ok = await post({ userId: "u1", text: "夕方の教室で座る女の子", aspect: 0.75, catalog })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.data.blueprint.template, "classroom")
  assert.equal(ok.json.data.blueprint.people[0].sitOn, 0)
  assert.deepEqual(ok.json.data.tokens, { input: 2100, output: 300 })
  assert.equal(ok.json.data.usage.limit, 5, "無料は 1 日 5 回")
  assert.equal(ok.json.data.usage.used, 1)
  assert.equal(ok.json.data.usage.costCoins, 3)
  assert.equal(ok.json.data.coins.freeSpent + ok.json.data.coins.premiumSpent, 3)
  assert.equal(await balance("u1"), before - 3, "3 コイン減る")
  const consumed = (await ledger("u1")).filter((row: any) => row.kind === "CONSUME" && row.source !== "test")
  assert.deepEqual(consumed.map((row: any) => [row.reason, row.source]), [["AIで構図", "studio_compose"]])
  assert.equal(lastGeminiBody.generationConfig.responseMimeType, "application/json")
  assert.ok(lastGeminiBody.contents[0].parts[0].text.includes("夕方の教室で座る女の子"))

  // AI が失敗したらコインを返し、回数も戻す
  geminiOk = false
  const failed = await post({ userId: "u1", text: "公園", catalog })
  assert.equal(failed.status, 502)
  geminiOk = true
  assert.equal(await balance("u1"), before - 3, "失敗した分は返す")
  assert.equal((await usageOf("u1")).used, 1)
  const refunds = (await ledger("u1")).filter((row: any) => row.source === "studio_compose_refund")
  assert.equal(refunds.reduce((sum: number, row: any) => sum + row.delta, 0), 3)

  // 使えない答え（人物がいない）も失敗にしてコインを返す
  geminiPeople = []
  const invalid = await post({ userId: "u1", text: "公園", catalog })
  assert.equal(invalid.status, 502)
  geminiPeople = null
  assert.equal(await balance("u1"), before - 3)

  // トークン数が残る
  const row = await d1.db.queryOne("SELECT count, input_tokens, output_tokens FROM studio_compose_usage WHERE user_id = 'u1'")
  assert.deepEqual({ ...row }, { count: 1, input_tokens: 2100, output_tokens: 300 })

  // 上限（コインは使わない）
  await d1.db.execute("UPDATE studio_compose_usage SET count = 5 WHERE user_id = 'u1'")
  const balanceAtLimit = await balance("u1")
  const limited = await post({ userId: "u1", text: "公園", catalog })
  assert.equal(limited.status, 429)
  assert.equal(limited.json.code, "limit")
  assert.equal(limited.json.data.usage.remaining, 0)
  assert.equal(await balance("u1"), balanceAtLimit)

  // 同時に押しても上限を超えない（残り 2 回に 6 回同時）
  await coins.grantCoins({ db: d1.db, userId: "u2", freeCoins: 0, premiumCoins: 100, kind: "GRANT", reason: "test", now: Math.floor(Date.now() / 1000) })
  await coins.consumeCoins({ db: d1.db, userId: "u2", amount: 1, reason: "test", source: "test" })
  const u2Before = await balance("u2")
  await d1.db.execute(
    "INSERT INTO studio_compose_usage(user_id, day, count, updated_at) VALUES ('u2', $1, 3, 0)",
    [new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10)],
  )
  const burst = await Promise.all(Array.from({ length: 6 }, () => post({ userId: "u2", text: "公園", catalog })))
  assert.equal(burst.filter((r) => r.status === 200).length, 2)
  assert.equal((await usageOf("u2")).used, 5)
  assert.equal(await balance("u2"), u2Before - 6)

  // 内部トークンが無ければ断る
  const denied = await app.request("/internal/studio/compose", { method: "POST", body: "{}" }, env)
  assert.equal(denied.status, 401)
  console.log("studio-compose ok")
} finally {
  globalThis.fetch = realFetch
  await d1.dispose()
}
