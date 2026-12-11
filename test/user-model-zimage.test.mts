// Z-Image 用の LoRA の判定と、ベースモデルの取り違えを弾く: npx tsx test/user-model-zimage.test.mts
import assert from "node:assert/strict"

const { validateSafetensorsHeader, isZImageLoraHeader } = await import(
  new URL("../src/lib/user-models/safetensors.ts", import.meta.url).pathname
)
const { mapCivitaiBaseModel } = await import(new URL("../src/lib/user-model-imports.ts", import.meta.url).pathname)
const { USER_MODEL_BASE_MODELS } = await import(new URL("../src/lib/user-models/common.ts", import.meta.url).pathname)

const header = (keys: string[], metadata?: Record<string, string>) => {
  const json: Record<string, unknown> = metadata ? { __metadata__: metadata } : {}
  keys.forEach((key, i) => {
    json[key] = { dtype: "BF16", shape: [1], data_offsets: [i * 2, i * 2 + 2] }
  })
  const bytes = new TextEncoder().encode(JSON.stringify(json))
  return { bytes, total: 8 + bytes.length + keys.length * 2 }
}

// 「グル(GL) for Z Image」（kohya 形式）と同じキー
const zKeys = [
  "lora_unet_layers_0_attention_to_k.alpha",
  "lora_unet_layers_0_attention_to_k.lora_down.weight",
  "lora_unet_layers_0_feed_forward_w1.lora_up.weight",
]
const sdxlLoraKeys = [
  "lora_unet_input_blocks_4_1_transformer_blocks_0_attn1_to_k.lora_down.weight",
  "lora_te2_text_model_encoder_layers_0_mlp_fc1.lora_down.weight",
]
// Anima の LoRA（テキストエンコーダーの layers_N_mlp）は Z-Image ではない
const animaKeys = ["lora_te_layers_0_mlp_down_proj.lora_down.weight", "lora_te_layers_0_self_attn_k_proj.lora_up.weight"]

assert.ok(USER_MODEL_BASE_MODELS.includes("ZIMAGE"))
assert.equal(isZImageLoraHeader(zKeys), true)
assert.equal(isZImageLoraHeader(["diffusion_model.layers.3.attention.to_q.lora_A.weight"]), true)
assert.equal(isZImageLoraHeader(["x.weight"], { "modelspec.architecture": "Z-Image/lora" }), true)
assert.equal(isZImageLoraHeader(["x.weight"], { ss_base_model_version: "z_image" }), true)
assert.equal(isZImageLoraHeader(sdxlLoraKeys), false)
assert.equal(isZImageLoraHeader(animaKeys, { ss_base_model_version: "anima" }), false)

{
  const h = header(zKeys)
  assert.equal(validateSafetensorsHeader(h.bytes, h.total, "LORA", { baseModel: "ZIMAGE" }).isZImage, true)
  assert.equal(validateSafetensorsHeader(h.bytes, h.total, "LORA", { baseModel: "OTHER" }).isZImage, true)
  assert.throws(() => validateSafetensorsHeader(h.bytes, h.total, "LORA", { baseModel: "SDXL" }), /Z-Image/)
  assert.throws(() => validateSafetensorsHeader(h.bytes, h.total, "LORA", { baseModel: "ILLUSTRIOUS" }), /Z-Image/)
}
{
  const h = header(sdxlLoraKeys)
  assert.equal(validateSafetensorsHeader(h.bytes, h.total, "LORA", { baseModel: "SDXL" }).isZImage, false)
}

assert.equal(mapCivitaiBaseModel("ZImageTurbo"), "ZIMAGE")
assert.equal(mapCivitaiBaseModel("Z Image Turbo"), "ZIMAGE")
assert.equal(mapCivitaiBaseModel("ZImageBase"), "ZIMAGE")
assert.equal(mapCivitaiBaseModel("Illustrious"), "ILLUSTRIOUS")
assert.equal(mapCivitaiBaseModel("Anima"), "ANIMA")
assert.equal(mapCivitaiBaseModel("Flux.1 D"), "OTHER")
console.log("ok")
