// MOSS Image のチェックポイントの判定と、プランごとの 1 ファイルの上限: npx tsx test/user-model-moss-size.test.mts
import assert from "node:assert/strict"

const { validateSafetensorsHeader, isMossCheckpointKeys } = await import(
  new URL("../src/lib/user-models/safetensors.ts", import.meta.url).pathname
)
const { userModelMaxBytes, userModelTooLargeMessage, defaultUserModelMaxBytes, defaultSubscriberCheckpointMaxBytes } =
  await import(new URL("../src/lib/user-models/common.ts", import.meta.url).pathname)
const { mapCivitaiBaseModel } = await import(new URL("../src/lib/user-model-imports.ts", import.meta.url).pathname)

const header = (keys: string[]) => {
  const json: Record<string, unknown> = {}
  keys.forEach((key, i) => {
    json[key] = { dtype: "BF16", shape: [1], data_offsets: [i * 2, i * 2 + 2] }
  })
  const bytes = new TextEncoder().encode(JSON.stringify(json))
  return { bytes, total: 8 + bytes.length + keys.length * 2 }
}

// cocoamixMoss01_bf16 と同じ形（ComfyUI 向けの書き出し、接頭辞なし）
const mossKeys = [
  "final_linear_video.weight",
  "layers.0.proj.o.weight",
  "shared_block_modulation.weight",
  "text_embedder.proj.weight",
  "video_embedder.weight",
]
const sdxlKeys = [
  "model.diffusion_model.input_blocks.0.0.weight",
  "conditioner.embedders.1.model.ln_final.weight",
  "first_stage_model.decoder.conv_in.weight",
]

assert.equal(isMossCheckpointKeys(mossKeys), true)
assert.equal(isMossCheckpointKeys(mossKeys.map((k) => `model.diffusion_model.${k}`)), true)
assert.equal(isMossCheckpointKeys(sdxlKeys), false)

{
  const h = header(mossKeys)
  assert.equal(validateSafetensorsHeader(h.bytes, h.total, "CHECKPOINT", { baseModel: "MOSS" }).isMoss, true)
  // 系統が分からないものは通す（生成側がファイルの中身で MOSS と判定する）
  assert.equal(validateSafetensorsHeader(h.bytes, h.total, "CHECKPOINT", { baseModel: "OTHER" }).isMoss, true)
  assert.throws(
    () => validateSafetensorsHeader(h.bytes, h.total, "CHECKPOINT", { baseModel: "ILLUSTRIOUS" }),
    (e: { code?: string }) => e.code === "BASE_MODEL_MISMATCH",
  )
}
{
  const h = header(sdxlKeys)
  assert.throws(
    () => validateSafetensorsHeader(h.bytes, h.total, "CHECKPOINT", { baseModel: "MOSS" }),
    (e: { code?: string }) => e.code === "BASE_MODEL_MISMATCH",
  )
  assert.equal(validateSafetensorsHeader(h.bytes, h.total, "CHECKPOINT", { baseModel: "SDXL" }).isMoss, false)
}

// CLIP・VAE の有無（SD1.5 / SDXL 系だけ見る）
{
  const unetOnly = ["model.diffusion_model.input_blocks.0.0.weight"]
  const noVae = [...unetOnly, "conditioner.embedders.1.model.ln_final.weight"]
  const noClip = [...unetOnly, "first_stage_model.decoder.conv_in.weight"]
  const sd15 = [...unetOnly, "cond_stage_model.transformer.text_model.final_layer_norm.weight", "first_stage_model.decoder.conv_in.weight"]
  const check = (keys: string[], baseModel: string) => {
    const h = header(keys)
    return validateSafetensorsHeader(h.bytes, h.total, "CHECKPOINT", { baseModel })
  }
  const missing = (e: { code?: string }) => e.code === "CHECKPOINT_MISSING_PARTS"
  for (const base of ["SDXL", "PONY", "ILLUSTRIOUS", "NOOBAI"]) {
    assert.throws(() => check(unetOnly, base), missing)
    assert.throws(() => check(noVae, base), missing)
    assert.throws(() => check(noClip, base), missing)
    assert.equal(check(sdxlKeys, base).isMoss, false)
  }
  assert.throws(() => check(unetOnly, "SD1.5"), missing)
  // SDXL の CLIP（conditioner.）は SD1.5 のものとは別
  assert.throws(() => check(sdxlKeys, "SD1.5"), missing)
  assert.equal(check(sd15, "SD1.5").isMoss, false)
  // 拡散モデルだけが正しい系統・系統不明は今までどおり通す
  assert.equal(check(unetOnly, "OTHER").isMoss, false)
  assert.equal(validateSafetensorsHeader(header(unetOnly).bytes, header(unetOnly).total, "CHECKPOINT").isMoss, false)
  // MOSS は拡散モデルだけが正しい形
  assert.equal(check(mossKeys, "MOSS").isMoss, true)
}

const settings = { maxBytes: { ...defaultUserModelMaxBytes }, subscriberCheckpointMaxBytes: defaultSubscriberCheckpointMaxBytes }
const GB = 1024 ** 3
assert.equal(userModelMaxBytes(settings, "CHECKPOINT", "FREE"), Math.floor(7.5 * GB))
for (const plan of ["LITE", "STANDARD", "PREMIUM"]) {
  assert.equal(userModelMaxBytes(settings, "CHECKPOINT", plan), 10 * GB)
}
// LoRA はプランで変わらない
assert.equal(userModelMaxBytes(settings, "LORA", "PREMIUM"), 1024 * 1024 * 1024)
// cocoamixMoss01_bf16（10,164,655,824 バイト）はサブスクなら入る
assert.ok(10_164_655_824 <= userModelMaxBytes(settings, "CHECKPOINT", "LITE"))
assert.ok(10_164_655_824 > userModelMaxBytes(settings, "CHECKPOINT", "FREE"))
assert.equal(
  userModelTooLargeMessage(settings, "CHECKPOINT", "FREE"),
  "チェックポイント は 7.5GB までです（サブスクに加入すると 10GB まで登録できます）",
)
assert.equal(userModelTooLargeMessage(settings, "CHECKPOINT", "PREMIUM"), "チェックポイント は 10GB までです")
assert.equal(userModelTooLargeMessage(settings, "LORA", "FREE"), "LoRA は 1GB までです")

assert.equal(mapCivitaiBaseModel("MOSS Image"), "MOSS")
assert.equal(mapCivitaiBaseModel("Illustrious"), "ILLUSTRIOUS")
assert.equal(mapCivitaiBaseModel("Flux.1 D"), "OTHER")

console.log("ok")
