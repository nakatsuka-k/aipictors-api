// ベースモデル（系統）の一覧と分類（Civitai 名・safetensors の中身・「その他」の分類し直し）: npx tsx test/user-model-base-models.test.mts
import assert from "node:assert/strict"

const base = await import(new URL("../src/lib/user-models/base-models.ts", import.meta.url).pathname)
const { validateSafetensorsHeader } = await import(new URL("../src/lib/user-models/safetensors.ts", import.meta.url).pathname)
const { USER_MODEL_BASE_MODELS } = await import(new URL("../src/lib/user-models/common.ts", import.meta.url).pathname)
const { reclassifyOtherUserModels, readSafetensorsInfoFromBucket, adoptDetectedBaseModel } = await import(
  new URL("../src/lib/user-models/reclassify.ts", import.meta.url).pathname
)

const header = (keys: string[], metadata?: Record<string, string>) => {
  const json: Record<string, unknown> = metadata ? { __metadata__: metadata } : {}
  keys.forEach((key, i) => {
    json[key] = { dtype: "BF16", shape: [1], data_offsets: [i * 2, i * 2 + 2] }
  })
  const bytes = new TextEncoder().encode(JSON.stringify(json))
  return { bytes, total: 8 + bytes.length + keys.length * 2 }
}

// ---- 実物のファイルから抜き出したキー ----
// 「グル(GL) ver 2.0 for Anima v2.0」（LoRA、kohya 形式）
const animaLoraKeys = [
  "lora_te_layers_0_mlp_down_proj.lora_down.weight",
  "lora_te_layers_0_self_attn_k_proj.lora_up.weight",
  "lora_unet_blocks_0_cross_attn_k_proj.lora_down.weight",
  "lora_unet_blocks_0_cross_attn_output_proj.alpha",
  "lora_unet_blocks_0_mlp_layer1.lora_up.weight",
  "lora_unet_blocks_0_self_attn_q_proj.lora_down.weight",
]
const animaLoraMeta = { ss_base_model_version: "anima", "modelspec.architecture": "anima-preview/lora" }
// 「MiaoMiao Harem Anima_1.6」（チェックポイント、メタデータなし）
const animaCheckpointKeys = [
  "net.blocks.0.adaln_modulation_self_attn.1.weight",
  "net.blocks.0.cross_attn.k_proj.weight",
  "net.blocks.0.mlp.layer1.weight",
  "net.blocks.0.self_attn.q_proj.weight",
  "net.final_layer.linear.weight",
  "net.llm_adapter.blocks.0.cross_attn.k_proj.weight",
  "net.llm_adapter.embed.weight",
]
const zKeys = ["lora_unet_layers_0_attention_to_k.alpha", "lora_unet_layers_0_feed_forward_w1.lora_up.weight"]
const sdxlLoraKeys = [
  "lora_unet_input_blocks_4_1_transformer_blocks_0_attn1_to_k.lora_down.weight",
  "lora_te2_text_model_encoder_layers_0_mlp_fc1.lora_down.weight",
]
// Wan・SD3/Flux の LoRA は Anima と間違えない
const wanLoraKeys = ["diffusion_model.blocks.0.self_attn.q.lora_A.weight", "diffusion_model.blocks.0.ffn.0.lora_A.weight"]
const fluxLoraKeys = ["lora_unet_double_blocks_0_img_attn_proj.lora_down.weight", "lora_unet_single_blocks_0_linear1.lora_down.weight"]

// ---- 一覧の整合 ----
for (const value of USER_MODEL_BASE_MODELS) {
  const family = base.BASE_MODEL_FAMILIES[value]
  assert.ok(family, `${value} が BASE_MODEL_FAMILIES にありません`)
  assert.ok(family.kinds.length > 0, `${value} の kinds が空です`)
}
assert.deepEqual(Object.keys(base.BASE_MODEL_FAMILIES).sort(), [...USER_MODEL_BASE_MODELS].sort())
assert.equal(base.baseModelSupportsKind("ANIMA", "LORA"), true)
assert.equal(base.baseModelSupportsKind("ANIMA", "CHECKPOINT"), true)
assert.equal(base.baseModelSupportsKind("ZIMAGE", "CHECKPOINT"), false)
assert.equal(base.baseModelSupportsKind("MOSS", "LORA"), false)
assert.match(base.unsupportedKindMessage("MOSS", "LORA"), /MOSS Image/)
assert.equal(base.unsupportedKindMessage("ANIMA", "LORA"), null)
// 生成できるのは対応済みの系統だけ（Anima・その他は登録だけ）
assert.equal(base.generationSupported("SDXL", "LORA"), true)
assert.equal(base.generationSupported("ZIMAGE", "LORA"), true)
assert.equal(base.generationSupported("ZIMAGE", "CHECKPOINT"), false)
assert.equal(base.generationSupported("ANIMA", "LORA"), false)
assert.equal(base.generationSupported("OTHER", "LORA"), false)

// ---- Civitai の名前 ----
const civitai: Array<[string, string]> = [
  ["SD 1.5", "SD1.5"],
  ["SD 1.5 LCM", "SD1.5"],
  ["SDXL 1.0", "SDXL"],
  ["SDXL Lightning", "SDXL"],
  ["Pony", "PONY"],
  ["Illustrious", "ILLUSTRIOUS"],
  ["NoobAI", "NOOBAI"],
  ["MOSS Image", "MOSS"],
  ["ZImageTurbo", "ZIMAGE"],
  ["Z Image Turbo", "ZIMAGE"],
  ["Anima", "ANIMA"],
  ["Flux.1 D", "OTHER"],
  ["Qwen", "OTHER"],
  ["Animagine", "OTHER"],
  ["", "OTHER"],
]
for (const [name, expected] of civitai) assert.equal(base.mapCivitaiBaseModel(name), expected, name)
assert.equal(base.mapCivitaiBaseModel(null), "OTHER")

// ---- 中身からの判定 ----
const detect = (keys: string[], kind: "LORA" | "CHECKPOINT", metadata: Record<string, string> = {}) =>
  base.detectBaseModel({ keys, metadata }, kind)
assert.equal(detect(animaLoraKeys, "LORA", animaLoraMeta), "ANIMA")
assert.equal(detect(animaLoraKeys, "LORA"), "ANIMA") // メタデータが無くてもキーで分かる
assert.equal(detect(["x.weight"], "LORA", { ss_base_model_version: "anima" }), "ANIMA")
assert.equal(detect(animaCheckpointKeys, "CHECKPOINT"), "ANIMA")
assert.equal(detect(zKeys, "LORA"), "ZIMAGE")
assert.equal(detect(sdxlLoraKeys, "LORA"), null)
assert.equal(detect(sdxlLoraKeys, "LORA", { ss_base_model_version: "animagine-xl-3.1" }), null)
assert.equal(detect(wanLoraKeys, "LORA"), null)
assert.equal(detect(fluxLoraKeys, "LORA"), null)

// ---- 登録の検査 ----
{
  const h = header(animaLoraKeys, animaLoraMeta)
  const seen: string[] = []
  const result = validateSafetensorsHeader(h.bytes, h.total, "LORA", { baseModel: "OTHER", onDetected: (b: string) => seen.push(b) })
  assert.equal(result.detected, "ANIMA")
  assert.deepEqual(seen, ["ANIMA"])
  assert.equal(validateSafetensorsHeader(h.bytes, h.total, "LORA", { baseModel: "ANIMA" }).detected, "ANIMA")
  // Anima の LoRA を SDXL・Z-Image として登録すると、生成で使えないまま「効く」と表示される
  for (const declared of ["SDXL", "ILLUSTRIOUS", "SD1.5", "ZIMAGE"]) {
    assert.throws(
      () => validateSafetensorsHeader(h.bytes, h.total, "LORA", { baseModel: declared }),
      (e: { code?: string; message?: string }) => e.code === "BASE_MODEL_MISMATCH" && /Anima/.test(e.message ?? ""),
      declared,
    )
  }
}
{
  const h = header(animaCheckpointKeys)
  assert.equal(validateSafetensorsHeader(h.bytes, h.total, "CHECKPOINT", { baseModel: "OTHER" }).detected, "ANIMA")
  assert.equal(validateSafetensorsHeader(h.bytes, h.total, "CHECKPOINT", { baseModel: "ANIMA" }).detected, "ANIMA")
  assert.throws(
    () => validateSafetensorsHeader(h.bytes, h.total, "CHECKPOINT", { baseModel: "SDXL" }),
    (e: { code?: string }) => e.code === "BASE_MODEL_MISMATCH",
  )
}
{
  // 判定の決め手が無いファイルは、登録した系統のまま通す（Anima は見落としで登録を止めない）
  const h = header(["lora_unet_blocks_0_something.lora_down.weight"])
  assert.equal(validateSafetensorsHeader(h.bytes, h.total, "LORA", { baseModel: "ANIMA" }).detected, null)
}
{
  const h = header(sdxlLoraKeys)
  assert.equal(validateSafetensorsHeader(h.bytes, h.total, "LORA", { baseModel: "SDXL" }).detected, null)
}
// 種類の取り違え
{
  const h = header(zKeys)
  assert.throws(
    () => validateSafetensorsHeader(h.bytes, h.total, "CHECKPOINT", { baseModel: "ZIMAGE", strictKind: false }),
    (e: { code?: string }) => e.code === "UNSUPPORTED_BASE_MODEL",
  )
}

// ---- 「その他」の分類し直し（R2 のファイルの先頭だけ読む）----
const encode = (keys: string[], metadata?: Record<string, string>) => {
  const h = header(keys, metadata)
  const out = new Uint8Array(8 + h.bytes.length)
  new DataView(out.buffer).setBigUint64(0, BigInt(h.bytes.length), true)
  out.set(h.bytes, 8)
  return out
}
const files: Record<string, Uint8Array> = {
  "models/anima-lora.safetensors": encode(animaLoraKeys, animaLoraMeta),
  "models/anima-ckpt.safetensors": encode(animaCheckpointKeys),
  "models/unknown.safetensors": encode(["something.weight"]),
  "models/zimage-ckpt.safetensors": encode(zKeys),
}
const bucket = {
  get: async (key: string, options?: { range?: { offset: number; length: number } }) => {
    const file = files[key]
    if (!file) return null
    const range = options?.range
    const slice = range ? file.slice(range.offset, range.offset + range.length) : file
    return { arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) }
  },
} as never
{
  const info = await readSafetensorsInfoFromBucket(bucket, "models/anima-lora.safetensors")
  assert.equal(info.keys.length, animaLoraKeys.length)
  assert.equal(info.metadata.ss_base_model_version, "anima")
  assert.equal(await readSafetensorsInfoFromBucket(bucket, "models/missing.safetensors"), null)
}
type Row = { id: string; kind: "LORA" | "CHECKPOINT"; name: string; r2_key: string; source_base_model: string | null; base_model: string }
const rows: Row[] = [
  { id: "a", kind: "LORA", name: "anima lora", r2_key: "models/anima-lora.safetensors", source_base_model: null, base_model: "OTHER" },
  { id: "b", kind: "CHECKPOINT", name: "anima ckpt", r2_key: "models/anima-ckpt.safetensors", source_base_model: "Anima", base_model: "OTHER" },
  { id: "c", kind: "LORA", name: "unknown", r2_key: "models/unknown.safetensors", source_base_model: "Flux.1 D", base_model: "OTHER" },
  // Z-Image はチェックポイントを登録できないので、中身が Z-Image でも変えない
  { id: "d", kind: "CHECKPOINT", name: "z ckpt", r2_key: "models/zimage-ckpt.safetensors", source_base_model: null, base_model: "OTHER" },
]
const updates: Array<{ text: string; params: unknown[] }> = []
const db = {
  query: async (_text: string, params: unknown[]) => {
    const id = params[0] as string | null
    return rows.filter((r) => r.base_model === "OTHER" && (id === null || r.id === id))
  },
  execute: async (text: string, params: unknown[]) => {
    updates.push({ text, params })
    const row = rows.find((r) => r.id === params[0])
    if (row && row.base_model === "OTHER") row.base_model = params[1] as string
  },
} as never
{
  const dry = await reclassifyOtherUserModels({ db, bucket, now: 1 }, { limit: 20, dryRun: true })
  assert.equal(updates.length, 0)
  assert.deepEqual(
    dry.results.map((r: { id: string; to: string | null; via: string | null }) => [r.id, r.to, r.via]),
    [["a", "ANIMA", "header"], ["b", "ANIMA", "source"], ["c", null, null], ["d", null, null]],
  )
  const done = await reclassifyOtherUserModels({ db, bucket, now: 1 }, { limit: 20, dryRun: false })
  assert.equal(done.changed, 2)
  assert.deepEqual(rows.map((r) => r.base_model), ["ANIMA", "ANIMA", "OTHER", "OTHER"])
  // 2 回目は変えるものが無い
  assert.equal((await reclassifyOtherUserModels({ db, bucket, now: 1 }, { limit: 20, dryRun: false })).changed, 0)
}
// 登録した人が選んだ系統は上書きしない
updates.length = 0
assert.equal(await adoptDetectedBaseModel(db, { id: "x", kind: "LORA", base_model: "SDXL" }, "ANIMA", 1), false)
assert.equal(await adoptDetectedBaseModel(db, { id: "x", kind: "LORA", base_model: "OTHER" }, "ANIMA", 1), true)
assert.equal(await adoptDetectedBaseModel(db, { id: "x", kind: "CHECKPOINT", base_model: "OTHER" }, "ZIMAGE", 1), false)
assert.equal(updates.length, 1)

console.log("ok")
