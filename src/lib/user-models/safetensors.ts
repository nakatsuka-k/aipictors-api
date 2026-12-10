// safetensors のヘッダーの検査
import { USER_MODEL_PART_SIZE, UserModelError } from "./common"
import type { UserModelKind } from "./common"
// safetensors のヘッダーは最初のパートに収まっていること（仕様上の上限は 100MB だが実物は数 MB 以下）
const MAX_SAFETENSORS_HEADER_BYTES = 32 * 1024 * 1024

// ---- safetensors の検証 ----

export class SafetensorsError extends UserModelError {
  constructor(message: string) {
    super(400, "INVALID_SAFETENSORS", message)
  }
}

const isLoraKey = (key: string) => /lora|hada_|lokr_|\.oft_|^oft_/i.test(key)

const isFullModelKey = (key: string) =>
  key.startsWith("model.diffusion_model.") || key.startsWith("first_stage_model.") || key.startsWith("conditioner.")

// MOSS Image（OpenMOSS の DiT）の拡散モデル。ComfyUI 向けの書き出しは接頭辞なし、元の形式は model.diffusion_model. 付き
const MOSS_MARKER_KEYS = ["video_embedder.weight", "final_linear_video.weight", "shared_block_modulation"]
const stripDiffusionPrefix = (key: string) => key.replace(/^(model\.)?diffusion_model\./, "")

// Z-Image（Tongyi の DiT）用の LoRA。kohya 形式は lora_unet_layers_0_attention_to_k、diffusers 形式は
// diffusion_model.layers.0.attention.to_k。SD/SDXL の LoRA（input_blocks・down_blocks・transformer_blocks）とは名前が違う
const Z_IMAGE_LORA_KEY = /(^|[._])layers[._]\d+[._](attention[._]to_(q|k|v|out)|feed_forward[._]w[123])/

/** Z-Image 用の LoRA か（学習ツールが書くメタデータか、キーの名前で判定する） */
export const isZImageLoraHeader = (keys: string[], metadata: Record<string, unknown> = {}) => {
  const meta = [metadata["modelspec.architecture"], metadata.ss_base_model_version]
    .filter((value): value is string => typeof value === "string")
    .join(" ")
  if (/z[\s_-]?image/i.test(meta)) return true
  return keys.some((key) => Z_IMAGE_LORA_KEY.test(key)) && !keys.some((key) => /input_blocks|down_blocks|lora_te2?_/.test(key))
}

const SD_FAMILY_BASE_MODELS = new Set(["SD1.5", "SDXL", "PONY", "ILLUSTRIOUS", "NOOBAI"])

/** キーの名前から MOSS Image の拡散モデルか判定する */
export const isMossCheckpointKeys = (keys: string[]) => {
  const stripped = new Set(keys.map(stripDiffusionPrefix))
  return MOSS_MARKER_KEYS.every((marker) => [...stripped].some((key) => key === marker || key.startsWith(`${marker}.`)))
}

// 先頭 8 バイト（ヘッダー長, u64 LE）＋ヘッダー JSON を検証する。ヘッダーの data_offsets から求めたサイズが totalSize と一致すること。
// strictKind=false のときは種類違いを KIND_MISMATCH にせず warnings に入れるだけ（Civitai から取り込む SDXL 以外の系統など、
// キーの名前から種類を判定できないことがあるため）
// baseModel: 登録時に選んだベースモデル。MOSS とそれ以外の取り違えは、作り直さないと生成で使えないので常に弾く
export type SafetensorsCheckOptions = { strictKind?: boolean; baseModel?: string | null; onWarning?: (message: string) => void }

export const validateSafetensorsHeader = (
  header: Uint8Array,
  totalSize: number,
  kind: UserModelKind,
  options: SafetensorsCheckOptions = {},
) => {
  const strictKind = options.strictKind ?? true
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(header))
  } catch {
    throw new SafetensorsError("safetensors のヘッダーを読めません")
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SafetensorsError("safetensors のヘッダーが不正です")
  }
  let dataEnd = 0
  const keys: string[] = []
  let metadata: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (key === "__metadata__") {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new SafetensorsError("safetensors の __metadata__ が不正です")
      }
      metadata = value as Record<string, unknown>
      continue
    }
    const tensor = value as { dtype?: unknown; shape?: unknown; data_offsets?: unknown }
    const offsets = tensor?.data_offsets
    if (
      typeof tensor?.dtype !== "string" ||
      !Array.isArray(tensor.shape) ||
      !Array.isArray(offsets) ||
      offsets.length !== 2 ||
      !offsets.every((n) => Number.isSafeInteger(n) && n >= 0) ||
      offsets[0] > offsets[1]
    ) {
      throw new SafetensorsError(`safetensors のテンソル情報が不正です: ${key.slice(0, 100)}`)
    }
    dataEnd = Math.max(dataEnd, offsets[1])
    keys.push(key)
  }
  if (keys.length === 0) {
    throw new SafetensorsError("safetensors にテンソルがありません")
  }
  if (8 + header.length + dataEnd !== totalSize) {
    throw new SafetensorsError("ファイルサイズが safetensors のヘッダーと一致しません（ファイルが壊れているか途中までです）")
  }
  const loraKeys = keys.filter(isLoraKey).length
  const fullKeys = keys.filter(isFullModelKey).length
  const mismatch =
    kind === "LORA" && loraKeys === 0 && fullKeys > 0
      ? "LoRA ではなくチェックポイントのファイルのようです"
      : kind === "CHECKPOINT" && fullKeys === 0 && loraKeys > 0
        ? "チェックポイントではなく LoRA のファイルのようです"
        : null
  if (mismatch) {
    if (strictKind) throw new UserModelError(400, "KIND_MISMATCH", mismatch)
    options.onWarning?.(mismatch)
  }
  const isMoss = kind === "CHECKPOINT" && isMossCheckpointKeys(keys)
  if (options.baseModel === "MOSS" && !isMoss) {
    throw new UserModelError(
      400,
      "BASE_MODEL_MISMATCH",
      "MOSS Image のチェックポイント（拡散モデルのファイル）ではないようです。ベースモデルを選び直してください",
    )
  }
  if (isMoss && options.baseModel && options.baseModel !== "MOSS" && options.baseModel !== "OTHER") {
    throw new UserModelError(400, "BASE_MODEL_MISMATCH", "MOSS Image のモデルのようです。ベースモデルに「MOSS Image」を選んでください")
  }
  // Z-Image の LoRA を SD/SDXL 系として登録すると、生成で SDXL のモデルに付けられて効かないまま「効く」と表示される
  const isZImage = kind === "LORA" && isZImageLoraHeader(keys, metadata)
  if (isZImage && options.baseModel && SD_FAMILY_BASE_MODELS.has(options.baseModel)) {
    throw new UserModelError(400, "BASE_MODEL_MISMATCH", "Z-Image 用の LoRA のようです。ベースモデルに「Z-Image」を選んでください")
  }
  if (options.baseModel === "ZIMAGE" && kind !== "LORA") {
    throw new UserModelError(400, "UNSUPPORTED_BASE_MODEL", "Z-Image はまだ LoRA だけ登録できます")
  }
  if (kind === "CHECKPOINT" && !isMoss) {
    const missing = missingCheckpointParts(keys, options.baseModel)
    if (missing.length > 0) {
      throw new UserModelError(
        400,
        "CHECKPOINT_MISSING_PARTS",
        `このファイルには ${missing.join("・")} が入っていないため、生成に使えません。CLIP・VAE 込みのチェックポイントを登録してください（拡散モデルだけのファイルは使えません）`,
      )
    }
  }
  return { tensorCount: keys.length, isMoss, isZImage }
}

// SD1.5 / SDXL 系のチェックポイントに必要な部品。拡散モデルだけが正しい形の系統（MOSS・Flux・その他）は見ない
const TEXT_ENCODER_PREFIX: Record<string, string> = {
  "SD1.5": "cond_stage_model.",
  SDXL: "conditioner.",
  PONY: "conditioner.",
  ILLUSTRIOUS: "conditioner.",
  NOOBAI: "conditioner.",
}

/** SD1.5 / SDXL 系で足りない部品の名前（CLIP・VAE）。対象外の系統は空 */
export const missingCheckpointParts = (keys: string[], baseModel: string | null | undefined) => {
  const textEncoderPrefix = baseModel ? TEXT_ENCODER_PREFIX[baseModel] : undefined
  if (!textEncoderPrefix) return []
  const missing: string[] = []
  if (!keys.some((key) => key.startsWith(textEncoderPrefix))) missing.push("CLIP（文章を読み取る部品）")
  if (!keys.some((key) => key.startsWith("first_stage_model."))) missing.push("VAE")
  return missing
}

// 流れてくるバイト列をそのまま通しながら safetensors のヘッダーを検証する TransformStream。
// 不正なら stream を error にする（R2 の uploadPart も失敗する）。onError で原因を受け取る。
export const createSafetensorsValidator = (
  totalSize: number,
  kind: UserModelKind,
  onError: (e: UserModelError) => void,
  options: SafetensorsCheckOptions = {},
) => {
  let buffer = new Uint8Array(0)
  let headerLength: number | null = null
  let done = false
  const fail = (controller: TransformStreamDefaultController<Uint8Array>, e: unknown) => {
    const error = e instanceof UserModelError ? e : new SafetensorsError("safetensors の検証に失敗しました")
    onError(error)
    controller.error(error)
  }
  const inspect = () => {
    if (headerLength === null && buffer.length >= 8) {
      const length = new DataView(buffer.buffer, buffer.byteOffset, 8).getBigUint64(0, true)
      if (length === 0n || length > BigInt(Math.min(MAX_SAFETENSORS_HEADER_BYTES, totalSize - 8, USER_MODEL_PART_SIZE - 8))) {
        throw new SafetensorsError("safetensors 形式のファイルではありません")
      }
      headerLength = Number(length)
    }
    if (headerLength !== null && buffer.length > 8 && buffer[8] !== 0x7b) {
      throw new SafetensorsError("safetensors 形式のファイルではありません")
    }
    if (headerLength !== null && buffer.length >= 8 + headerLength) {
      validateSafetensorsHeader(buffer.subarray(8, 8 + headerLength), totalSize, kind, options)
      done = true
      buffer = new Uint8Array(0)
    }
  }
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      let offset = 0
      while (!done && offset < chunk.length) {
        // まず先頭 8 バイト、次にヘッダー本体だけを溜める
        const need = headerLength === null ? 8 : 8 + headerLength
        const take = chunk.subarray(offset, offset + (need - buffer.length))
        const merged = new Uint8Array(buffer.length + take.length)
        merged.set(buffer)
        merged.set(take, buffer.length)
        buffer = merged
        offset += take.length
        try {
          inspect()
        } catch (e) {
          fail(controller, e)
          return
        }
      }
      controller.enqueue(chunk)
    },
    flush(controller) {
      if (!done) {
        fail(controller, new SafetensorsError("safetensors のヘッダーが最初のパートに収まっていません"))
      }
    },
  })
}
