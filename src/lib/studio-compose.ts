// @ts-nocheck -- 周りのファイルに合わせて型は付けていない
import { fetchWithTimeout } from "./fetch-timeout"
import { consumeCoins, grantCoins } from "./coins"
import { resolveCoinPlanType } from "./daily-coins"
import { getNow } from "./db"

/**
 * 3Dスタジオの「AIで構図」: 作りたい場面の文章から、3D シーンの設計図（人物・ポーズ・物・カメラ・背景）を作る。
 * 素材・ポーズの一覧（catalog）はサイトのサーバーが studio-catalog から作って送る（ここに同じ一覧を持たないのでずれない）。
 * 設計図を 3D シーンに組み立てるのはサイト側（studio-compose.ts）
 */

/** 入力の文字数 */
export var STUDIO_COMPOSE_MAX_TEXT = 300

/**
 * 料金と 1 日（日本時間）の回数（仮の値。変えるときはここだけ。サイトの表示はこの API の値を出す）
 * 原価は 1 回 約 0.18 円（Flash-Lite、入力 約 2,250・出力 約 420 トークン）
 */
export var studioComposeSettings = {
  /** 1 回のコイン（フリーコインから先に使う。「生成にプレミアムコインを使わない」設定ならフリーだけ） */
  costCoins: 3,
  dailyLimitByPlan: {
    FREE: 5,
    LITE: 20,
    STANDARD: 40,
    PREMIUM: 80
  }
}

export var studioComposeDailyLimitByPlan = studioComposeSettings.dailyLimitByPlan

/** コインの台帳に残す名前（履歴に「AIで構図」と出る） */
export var STUDIO_COMPOSE_COIN_REASON = "AIで構図"
export var STUDIO_COMPOSE_COIN_SOURCE = "studio_compose"

// いちばん安い Flash-Lite（AGENTS.md「AI モデルの費用」）。ほかのモデルに変えない
export var STUDIO_COMPOSE_MODEL = "gemini-3.1-flash-lite"

export var STUDIO_COMPOSE_MAX_PEOPLE = 5
export var STUDIO_COMPOSE_MAX_OBJECTS = 16

// 追加の素材は「カテゴリ/名前」（animal/cat）
var ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}(\/[a-z0-9][a-z0-9-]{0,39})?$/
var CATALOG_KINDS = ["characters", "poses", "objects", "templates"]

/** 日本時間の日付（YYYY-MM-DD） */
export var toJstDay = (now) => new Date((now + 9 * 3600) * 1000).toISOString().slice(0, 10)

/**
 * サイトから届いた一覧を確かめる（id は英小文字・数字・ハイフン、説明は短く、数も上限まで）
 * @returns 正しければ一覧、だめなら null
 */
export var parseStudioComposeCatalog = (value) => {
  if (!value || typeof value !== "object") return null
  var catalog = {}
  for (var kind of CATALOG_KINDS) {
    var items = value[kind]
    if (!Array.isArray(items) || items.length === 0 || items.length > 120) return null
    var seen = new Set()
    catalog[kind] = []
    for (var item of items) {
      if (!item || typeof item.id !== "string" || !ID_PATTERN.test(item.id) || seen.has(item.id)) return null
      seen.add(item.id)
      catalog[kind].push({ id: item.id, note: String(item.note ?? "").replace(/\s+/g, " ").slice(0, 200) })
    }
  }
  return catalog
}

var listCatalog = (items) => items.map((item) => `- ${item.id}: ${item.note}`).join("\n")

/** Gemini に渡す説明（座標の決まり・一覧） */
export var buildStudioComposePrompt = (props) => {
  var { catalog, text, aspect } = props
  return `You design 3D staging for an anime illustration generator. The user describes a scene (often in Japanese). Output a JSON blueprint that a 3D posing tool turns into mannequins, furniture, a camera and background prompts. Pose and depth of the 3D scene drive the final image, so placement must make physical sense.

Coordinates (meters, Y up):
- The camera looks at the scene from +z toward -z when camera.azimuth is 0. +x is screen right, -x is screen left.
- A person with facing 0 faces the camera (+z). facing 90 = faces screen right, -90 = screen left, 180 = back to the camera.
- Furniture with rotation 0 has its front toward +z (a sitter on a chair/sofa/bed edge faces +z). rotation 180 turns it toward -z.
- Keep everything within x -2.4..2.4 and z -2.0..1.8. Room templates have a back wall at z=-2.2 and a left wall at x=-2.6, so furniture against the back wall sits near z=-1.8.
- Leave space: people and furniture must not overlap (people ~0.5m wide, desks ~1.0x0.6m, beds 1x2m). Two people talking stand ~0.9-1.2m apart facing each other partly toward the camera (e.g. facing 50 and -50).
- objects[].y is the height of the object's base above the floor (0 for floor; ~0.72 for things on a desk/table, ~0.55 on a side table, ~0.45 on a bed).
- To seat a person, add a seat object (chair, sofa, bed, etc.) and set the person's sitOn to that object's index in objects; use a sitting pose. The tool snaps the person onto the seat, so x/z/facing are taken from the seat. A desk goes in front of a chair: chair at z, desk at z+0.6 (both rotation 0) means the sitter faces the camera across the desk; desk at z-0.6 with the chair rotated 180 means the sitter has their back to the camera.
- Upper-body poses (look-back, wave, stretch, peace, etc.) can also be combined with sitOn: the legs sit, the arms keep the pose.
- Floor poses (lie, knees, seiza, cross-legged, side-sit, kneel, crouch) do not use sitOn. To lie on a bed, put the person at the bed position with lift ~0.45 and sitOn -1.
- lift raises a person above the floor (jump/floating poses, or lying on a bed). Otherwise 0.
- Animals, vehicles and props: use the matching object id when the list has one (e.g. "animal/cat" for a cat, "props/umbrella" for an umbrella). Things held in a hand (umbrella, smartphone, sword) go next to the person at hand height (y ~0.9) and in the person's tags. Animals stand on the floor (y 0) or on furniture (y = its surface height). If nothing in the list fits, mention it in sceneTags; place a "box" (scale ~0.6) as a stand-in only for an animal/prop the user actually mentioned; never add filler boxes.
- Use objects to dress the background so the place is recognizable (e.g. trees and flowers in a park, street lights and buildings in a town), but keep them away from the people.

Template: pick a room/outdoor template when it fits ("none" for plain or unusual places). The template supplies walls, floor and some furniture; furniture you place replaces template furniture nearby.

Camera:
- angle: eye (eye level), high (looking down, 俯瞰), low (looking up, 煽り/あおり), top (straight down from above, 真上).
- shot: full (whole body), knee (knees up), waist (waist up), face (face close-up).
- azimuth: horizontal angle around the scene in degrees (0 front, positive = camera moves to the scene's right, i.e. sees people from their left side). Use 0-30 unless the user asks for a side/back view.
- subject: index of the main person to frame (-1 = frame everyone).

Text fields:
- sceneTags: English Danbooru-style tags for place, background, time of day, weather, lighting and props, comma separated (max ~15 tags). Do not describe the people here except animals/props.
- sceneJa: one short natural Japanese sentence describing the scene/background (場所・時間・光).
- people[].tags: English tags for that person's appearance/expression/action (e.g. "school uniform, long hair, smile, looking back"). No count tags like 1girl.
- people[].poseTags: 2-5 English Danbooru-style tags for the exact body pose of that person (arms, legs, torso, head; e.g. "arms up, standing on one leg, looking up", "hands on hips, leaning forward", "dancing, spread arms"). The tool picks the closest of thousands of motion-capture poses of the chosen pose type with these tags, so describe what the limbs do; "" if the pose id already says everything.
- people[].gender: girl or boy.

Use only ids from these lists.
Characters (model):
${listCatalog(catalog.characters)}
Poses:
${listCatalog(catalog.poses)}
Objects:
${listCatalog(catalog.objects)}
Templates:
${listCatalog(catalog.templates)}

At most ${STUDIO_COMPOSE_MAX_PEOPLE} people and ${STUDIO_COMPOSE_MAX_OBJECTS} objects. Default to 1 person if the count is unclear. Image aspect (width/height): ${aspect.toFixed(2)}.

Scene description:
"""${text}"""`
}

/** Gemini の responseSchema（id は一覧の enum に限る） */
export var buildStudioComposeSchema = (catalog) => {
  var ids = (kind) => catalog[kind].map((item) => item.id)
  return {
    type: "OBJECT",
    properties: {
      template: { type: "STRING", enum: ["none", ...ids("templates")] },
      sceneTags: { type: "STRING" },
      sceneJa: { type: "STRING" },
      people: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            model: { type: "STRING", enum: ids("characters") },
            gender: { type: "STRING", enum: ["girl", "boy"] },
            pose: { type: "STRING", enum: ids("poses") },
            x: { type: "NUMBER" },
            z: { type: "NUMBER" },
            facing: { type: "NUMBER" },
            lift: { type: "NUMBER" },
            sitOn: { type: "INTEGER" },
            tags: { type: "STRING" },
            poseTags: { type: "STRING" }
          },
          required: ["model", "gender", "pose", "x", "z", "facing", "lift", "sitOn", "tags", "poseTags"],
          propertyOrdering: ["model", "gender", "pose", "poseTags", "x", "z", "facing", "lift", "sitOn", "tags"]
        }
      },
      objects: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            id: { type: "STRING", enum: ids("objects") },
            x: { type: "NUMBER" },
            y: { type: "NUMBER" },
            z: { type: "NUMBER" },
            rotation: { type: "NUMBER" },
            scale: { type: "NUMBER" },
            inFrame: { type: "BOOLEAN" }
          },
          required: ["id", "x", "y", "z", "rotation", "scale", "inFrame"],
          propertyOrdering: ["id", "x", "y", "z", "rotation", "scale", "inFrame"]
        }
      },
      camera: {
        type: "OBJECT",
        properties: {
          angle: { type: "STRING", enum: ["eye", "high", "low", "top"] },
          shot: { type: "STRING", enum: ["full", "knee", "waist", "face"] },
          azimuth: { type: "NUMBER" },
          subject: { type: "INTEGER" }
        },
        required: ["angle", "shot", "azimuth", "subject"],
        propertyOrdering: ["angle", "shot", "azimuth", "subject"]
      }
    },
    required: ["template", "sceneTags", "sceneJa", "objects", "people", "camera"],
    // 物を先に書かせる（人物の sitOn が物の番号を指すので）
    propertyOrdering: ["template", "sceneTags", "sceneJa", "objects", "people", "camera"]
  }
}

var num = (value, min, max, fallback) => {
  var n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.round(Math.min(max, Math.max(min, n)) * 1000) / 1000
}

var text = (value, max) => String(value ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, max)

var oneOf = (value, list, fallback) => (list.includes(value) ? value : fallback)

/**
 * Gemini の答えを確かめて丸める（知らない id は落とす・範囲外は丸める・座る家具の番号は付け直す）
 */
export var sanitizeStudioComposeBlueprint = (raw, catalog) => {
  var has = (kind) => new Set(catalog[kind].map((item) => item.id))
  var objectIds = has("objects")
  var poseIds = has("poses")
  var characterIds = has("characters")
  var templateIds = has("templates")
  var source = raw && typeof raw === "object" ? raw : {}
  var objectIndex = new Map()
  var objects = []
  ;(Array.isArray(source.objects) ? source.objects : []).forEach((item, index) => {
    if (!item || !objectIds.has(item.id) || objects.length >= STUDIO_COMPOSE_MAX_OBJECTS) return
    objectIndex.set(index, objects.length)
    objects.push({
      id: item.id,
      x: num(item.x, -2.5, 2.5, 0),
      y: num(item.y, 0, 2.5, 0),
      z: num(item.z, -2.1, 2, 0),
      rotation: num(item.rotation, -360, 360, 0),
      scale: num(item.scale, 0.5, 2, 1),
      inFrame: item.inFrame === true
    })
  })
  var people = (Array.isArray(source.people) ? source.people : [])
    .filter((item) => item && typeof item === "object")
    .slice(0, STUDIO_COMPOSE_MAX_PEOPLE)
    .map((item) => {
      var seat = Number.isInteger(item.sitOn) && objectIndex.has(item.sitOn) ? objectIndex.get(item.sitOn) : -1
      return {
        model: characterIds.has(item.model) ? item.model : catalog.characters[0].id,
        gender: oneOf(item.gender, ["girl", "boy"], "girl"),
        pose: poseIds.has(item.pose) ? item.pose : catalog.poses[0].id,
        x: num(item.x, -2.4, 2.4, 0),
        z: num(item.z, -2, 1.8, 0),
        facing: num(item.facing, -360, 360, 0),
        lift: num(item.lift, 0, 2, 0),
        sitOn: seat,
        tags: text(item.tags, 300),
        poseTags: text(item.poseTags, 160).replace(/\s+/g, " ")
      }
    })
  if (people.length === 0) {
    people.push({ model: catalog.characters[0].id, gender: "girl", pose: catalog.poses[0].id, x: 0, z: 0, facing: 0, lift: 0, sitOn: -1, tags: "", poseTags: "" })
  }
  var camera = source.camera && typeof source.camera === "object" ? source.camera : {}
  var subject = Number.isInteger(camera.subject) && camera.subject >= 0 && camera.subject < people.length ? camera.subject : -1
  return {
    template: templateIds.has(source.template) ? source.template : "none",
    sceneTags: text(source.sceneTags, 400),
    sceneJa: text(source.sceneJa, 200),
    objects,
    people,
    camera: {
      angle: oneOf(camera.angle, ["eye", "high", "low", "top"], "eye"),
      shot: oneOf(camera.shot, ["full", "knee", "waist", "face"], "full"),
      azimuth: num(camera.azimuth, -180, 180, 0),
      subject
    }
  }
}

/** 答えが設計図として使えるか（知っているモデル・ポーズの人物が 1 人以上、カメラがある） */
export var isUsableBlueprint = (raw, catalog) => {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.people)) return false
  if (!raw.camera || typeof raw.camera !== "object") return false
  var poses = new Set(catalog.poses.map((item) => item.id))
  var models = new Set(catalog.characters.map((item) => item.id))
  return raw.people.some((item) => item && poses.has(item.pose) && models.has(item.model))
}

/**
 * Gemini で設計図を作る
 * @returns { blueprint, inputTokens, outputTokens, model }
 */
export var generateStudioComposeBlueprint = async (props) => {
  var { apiKey, catalog, text: sceneText, aspect, fetchImpl = (input, init) => fetchWithTimeout(input, init, 45_000) } = props
  if (!apiKey) throw new Error("GEMINI_API_KEY is not configured")
  var response = await fetchImpl(
    `https://generativelanguage.googleapis.com/v1beta/models/${STUDIO_COMPOSE_MODEL}:generateContent?key=${apiKey}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: buildStudioComposePrompt({ catalog, text: sceneText, aspect }) }] }],
        generationConfig: {
          temperature: 0.4,
          maxOutputTokens: 3000,
          responseMimeType: "application/json",
          responseSchema: buildStudioComposeSchema(catalog)
        }
      })
    }
  )
  if (!response.ok) {
    var detail = await response.text().catch(() => "")
    throw new Error(`gemini ${response.status}: ${detail.slice(0, 200)}`)
  }
  var json = await response.json()
  var body = json.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("") ?? ""
  var parsed = JSON.parse(body)
  // 人物が 1 人もいない・カメラが無いなど、設計図になっていない答えは失敗にする（コインは返す）
  if (!isUsableBlueprint(parsed, catalog)) throw new Error("invalid blueprint")
  return {
    blueprint: sanitizeStudioComposeBlueprint(parsed, catalog),
    inputTokens: Number(json.usageMetadata?.promptTokenCount ?? 0),
    outputTokens: Number(json.usageMetadata?.candidatesTokenCount ?? 0) + Number(json.usageMetadata?.thoughtsTokenCount ?? 0),
    model: STUDIO_COMPOSE_MODEL
  }
}

/** 今日の回数と上限・1 回のコイン */
export var getStudioComposeUsage = async (db, userId, now = getNow()) => {
  var [planType, row] = await Promise.all([
    resolveCoinPlanType(db, userId, null, now),
    db.queryOne("SELECT count FROM studio_compose_usage WHERE user_id = $1 AND day = $2", [userId, toJstDay(now)])
  ])
  var limit = studioComposeSettings.dailyLimitByPlan[planType] ?? studioComposeSettings.dailyLimitByPlan.FREE
  var used = Number(row?.count ?? 0)
  return { planType, limit, used, remaining: Math.max(0, limit - used), costCoins: studioComposeSettings.costCoins }
}

/**
 * 今日の 1 回分を取る（上限より少ないときだけ 1 増やす。同時に押されても上限を超えない）
 * @returns 取れたら true
 */
export var reserveStudioComposeSlot = async (db, props) => {
  var now = props.now ?? getNow()
  var rows = await db.query(
    `INSERT INTO studio_compose_usage(user_id, day, count, input_tokens, output_tokens, updated_at)
     VALUES ($1, $2, 1, 0, 0, $3)
     ON CONFLICT (user_id, day) DO UPDATE SET count = studio_compose_usage.count + 1, updated_at = excluded.updated_at
       WHERE studio_compose_usage.count < $4
     RETURNING count`,
    [props.userId, toJstDay(now), now, props.limit]
  )
  return rows.length > 0 && Number(rows[0].count) <= props.limit
}

/** 1 回分のコインを使う（台帳に「AIで構図」で残る） */
export var consumeStudioComposeCoins = (db, props) =>
  consumeCoins({
    db,
    userId: props.userId,
    amount: studioComposeSettings.costCoins,
    reason: STUDIO_COMPOSE_COIN_REASON,
    source: STUDIO_COMPOSE_COIN_SOURCE,
    freeOnly: props.freeOnly === true
  })

/** 失敗したときにコインを返す（使った種類のまま。フリーは今日の 24:00 まで＝元の日次コインと同じ） */
export var refundStudioComposeCoins = async (db, props) => {
  var now = props.now ?? getNow()
  var reason = "AIで構図の返却（構図を作れなかった）"
  var source = "studio_compose_refund"
  if (props.premiumSpent > 0) {
    await grantCoins({ db, userId: props.userId, freeCoins: 0, premiumCoins: props.premiumSpent, kind: "GRANT", reason, source, now })
  }
  if (props.freeSpent > 0) {
    await grantCoins({ db, userId: props.userId, freeCoins: props.freeSpent, premiumCoins: 0, kind: "GRANT", reason, source, now })
  }
}

/** 回数・トークン数を足す（count は戻すときに -1） */
export var addStudioComposeUsage = async (db, props) => {
  var now = props.now ?? getNow()
  await db.execute(
    `INSERT INTO studio_compose_usage(user_id, day, count, input_tokens, output_tokens, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_id, day) DO UPDATE SET
       count = max(0, studio_compose_usage.count + excluded.count),
       input_tokens = studio_compose_usage.input_tokens + excluded.input_tokens,
       output_tokens = studio_compose_usage.output_tokens + excluded.output_tokens,
       updated_at = excluded.updated_at`,
    [props.userId, toJstDay(now), props.count ?? 0, props.inputTokens ?? 0, props.outputTokens ?? 0, now]
  )
}
