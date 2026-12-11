// みんなのモデル（LoRA・チェックポイント）のベースモデル（系統）の一覧。
// Civitai の「Base Model」と同じ分類を、ここ 1 か所で決める:
//   - 何を登録できるか（kinds）と、今の生成サーバーで生成できるか（generation）
//   - Civitai の baseModel の名前 → 系統（civitai）
//   - safetensors のヘッダー（キーの名前・メタデータ）から系統を判定する（detect）
// 新しい系統（Flux・Qwen-Image など）を足す手順は docs/user-model-base-models.md。
// USER_MODEL_BASE_MODELS（common.ts）に値を足すと、ここに項目が無い間は型エラーになる
import type { USER_MODEL_BASE_MODELS, UserModelKind } from "./common"

export type UserModelBaseModel = (typeof USER_MODEL_BASE_MODELS)[number]

/** safetensors のヘッダーから読んだ、判定に使う情報 */
export type SafetensorsInfo = {
  keys: string[]
  metadata: Record<string, unknown>
}

export type BaseModelFamily = {
  /** エラー文に出す名前 */
  label: string
  /** 登録できる種類。ここに無い種類は UNSUPPORTED_BASE_MODEL で断る */
  kinds: readonly UserModelKind[]
  /** 今の生成サーバーで生成に使えるか。false は登録・一覧表示だけ（取り込みで注意を出す）。OTHER も false */
  generation: boolean
  /** Civitai の version.baseModel がこれに当たれば、この系統にする */
  civitai: readonly RegExp[]
  /** SD1.5 / SDXL 系（同じ CLIP・VAE を持つチェックポイント）。CLIP・VAE の有無を検査する */
  checkpointTextEncoderPrefix?: string
  /** safetensors の中身から判定する。決め手がある系統だけ書く（SD 系はキー名だけでは分けられない） */
  detect?: Partial<Record<UserModelKind, (info: SafetensorsInfo) => boolean>>
  /**
   * true なら、この系統で登録されたファイルが detect に当たらないとき登録を断る（取り違えると生成で使えない系統）。
   * false は、当たったのに別の系統で登録されたときだけ断る（見落としで登録を止めない）
   */
  strictDetect?: boolean
}

const metadataText = (info: SafetensorsInfo) =>
  [info.metadata["modelspec.architecture"], info.metadata.ss_base_model_version]
    .filter((value): value is string => typeof value === "string")
    .join(" ")

// MOSS Image（OpenMOSS の DiT）の拡散モデル。ComfyUI 向けの書き出しは接頭辞なし、元の形式は model.diffusion_model. 付き
const MOSS_MARKER_KEYS = ["video_embedder.weight", "final_linear_video.weight", "shared_block_modulation"]
const stripDiffusionPrefix = (key: string) => key.replace(/^(model\.)?diffusion_model\./, "")

/** キーの名前から MOSS Image の拡散モデルか判定する */
export const isMossCheckpointKeys = (keys: string[]) => {
  const stripped = new Set(keys.map(stripDiffusionPrefix))
  return MOSS_MARKER_KEYS.every((marker) => [...stripped].some((key) => key === marker || key.startsWith(`${marker}.`)))
}

// Z-Image（Tongyi の DiT）用の LoRA。kohya 形式は lora_unet_layers_0_attention_to_k、diffusers 形式は
// diffusion_model.layers.0.attention.to_k。SD/SDXL の LoRA（input_blocks・down_blocks・transformer_blocks）とは名前が違う
const Z_IMAGE_LORA_KEY = /(^|[._])layers[._]\d+[._](attention[._]to_(q|k|v|out)|feed_forward[._]w[123])/

/** Z-Image 用の LoRA か（学習ツールが書くメタデータか、キーの名前で判定する） */
export const isZImageLoraHeader = (keys: string[], metadata: Record<string, unknown> = {}) => {
  if (/z[\s_-]?image/i.test(metadataText({ keys, metadata }))) return true
  return keys.some((key) => Z_IMAGE_LORA_KEY.test(key)) && !keys.some((key) => /input_blocks|down_blocks|lora_te2?_/.test(key))
}

// Anima（CircleStone Labs。Cosmos-Predict2 系の DiT、テキストエンコーダーは Qwen3）。実物のファイルで確かめた形:
//   LoRA（kohya 形式）: ss_base_model_version=anima・modelspec.architecture=anima-preview/lora、
//     キー lora_unet_blocks_0_self_attn_q_proj・lora_unet_blocks_0_cross_attn_k_proj・lora_unet_blocks_0_mlp_layer1
//   チェックポイント: メタデータなし、キー net.blocks.0.self_attn.q_proj.weight・net.blocks.0.mlp.layer1.weight・net.llm_adapter.*
// Wan の LoRA（blocks.N.self_attn.q・ffn）や SD3/Flux（transformer_blocks）とは _proj と mlp_layerN で分かれる
const ANIMA_BLOCK_KEY = /(^|[._])blocks[._]\d+[._](self_attn|cross_attn)[._](q|k|v|output)_proj/
const ANIMA_MLP_KEY = /(^|[._])blocks[._]\d+[._]mlp[._]layer[12]/

const ANIMA_ADAPTER_KEY = /(^|[._])llm_adapter[._]/

const isAnimaHeader = (info: SafetensorsInfo) => {
  if (/(^|[^a-z0-9])anima($|[^a-z])/i.test(metadataText(info))) return true
  if (info.keys.some((key) => ANIMA_ADAPTER_KEY.test(key))) return true
  return info.keys.some((key) => ANIMA_BLOCK_KEY.test(key)) && info.keys.some((key) => ANIMA_MLP_KEY.test(key))
}

const ALL_KINDS: readonly UserModelKind[] = ["LORA", "CHECKPOINT"]

export const BASE_MODEL_FAMILIES: Record<UserModelBaseModel, BaseModelFamily> = {
  "SD1.5": {
    label: "SD 1.5",
    kinds: ALL_KINDS,
    generation: true,
    civitai: [/^SD 1\.5/i],
    checkpointTextEncoderPrefix: "cond_stage_model.",
  },
  SDXL: {
    label: "SDXL",
    kinds: ALL_KINDS,
    generation: true,
    civitai: [/^SDXL (1\.0|Turbo|Lightning|Hyper)/i],
    checkpointTextEncoderPrefix: "conditioner.",
  },
  PONY: {
    label: "Pony",
    kinds: ALL_KINDS,
    generation: true,
    civitai: [/^Pony$/i],
    checkpointTextEncoderPrefix: "conditioner.",
  },
  ILLUSTRIOUS: {
    label: "Illustrious",
    kinds: ALL_KINDS,
    generation: true,
    civitai: [/^Illustrious$/i],
    checkpointTextEncoderPrefix: "conditioner.",
  },
  NOOBAI: {
    label: "NoobAI",
    kinds: ALL_KINDS,
    generation: true,
    civitai: [/^NoobAI$/i],
    checkpointTextEncoderPrefix: "conditioner.",
  },
  // 拡散モデルだけのファイル。テキストエンコーダー・VAE は公式の MOSS Image と共通。LoRA は未対応
  MOSS: {
    label: "MOSS Image",
    kinds: ["CHECKPOINT"],
    generation: true,
    civitai: [/^MOSS( Image)?$/i],
    detect: { CHECKPOINT: (info) => isMossCheckpointKeys(info.keys) },
    strictDetect: true,
  },
  // 生成サーバーが Z-Image Turbo の拡散モデルに掛ける LoRA。チェックポイントは未対応
  ZIMAGE: {
    label: "Z-Image",
    kinds: ["LORA"],
    generation: true,
    civitai: [/^Z[\s_-]?Image/i],
    detect: { LORA: (info) => isZImageLoraHeader(info.keys, info.metadata) },
  },
  // 非商用ライセンスのためサイトでは生成できない。登録して系統を覚えておき、合わない LoRA を一覧から隠す
  ANIMA: {
    label: "Anima",
    kinds: ALL_KINDS,
    generation: false,
    civitai: [/^Anima($|[\s_-])/i],
    detect: { LORA: isAnimaHeader, CHECKPOINT: isAnimaHeader },
  },
  OTHER: {
    label: "その他",
    kinds: ALL_KINDS,
    generation: false,
    civitai: [],
  },
}

const FAMILY_VALUES = Object.keys(BASE_MODEL_FAMILIES) as UserModelBaseModel[]

export const isUserModelBaseModel = (value: unknown): value is UserModelBaseModel =>
  typeof value === "string" && Object.hasOwn(BASE_MODEL_FAMILIES, value)

/** SD1.5 / SDXL 系で CLIP・VAE を検査する系統の、CLIP のキーの接頭辞 */
export const checkpointTextEncoderPrefix = (baseModel: string | null | undefined) =>
  isUserModelBaseModel(baseModel) ? BASE_MODEL_FAMILIES[baseModel].checkpointTextEncoderPrefix : undefined

/** この系統でこの種類を登録できるか */
export const baseModelSupportsKind = (baseModel: string | null | undefined, kind: UserModelKind) =>
  !isUserModelBaseModel(baseModel) || BASE_MODEL_FAMILIES[baseModel].kinds.includes(kind)

/** 登録できない組み合わせのときの文。登録できるなら null */
export const unsupportedKindMessage = (
  baseModel: string | null | undefined,
  kind: UserModelKind,
  verb: "登録できます" | "選べます" | "取り込めます" = "登録できます",
) => {
  if (!isUserModelBaseModel(baseModel) || baseModelSupportsKind(baseModel, kind)) return null
  const family = BASE_MODEL_FAMILIES[baseModel]
  const kindLabel = family.kinds.map((k) => (k === "LORA" ? "LoRA" : "チェックポイント")).join("・")
  const other = kind === "LORA" ? "LoRA" : "チェックポイント"
  return `${family.label} は${kindLabel}だけ${verb}（${other}にはまだ対応していません）`
}

/** Civitai の version.baseModel → 系統。当たるものが無ければ OTHER（元の名前は source_base_model に残す） */
export const mapCivitaiBaseModel = (raw: string | undefined | null): UserModelBaseModel => {
  const value = (raw ?? "").trim()
  if (!value) return "OTHER"
  return FAMILY_VALUES.find((key) => BASE_MODEL_FAMILIES[key].civitai.some((pattern) => pattern.test(value))) ?? "OTHER"
}

/** safetensors の中身から系統を判定する。決め手が無ければ null（SD 系はキー名だけでは分けられない） */
export const detectBaseModel = (info: SafetensorsInfo, kind: UserModelKind): UserModelBaseModel | null =>
  FAMILY_VALUES.find((key) => BASE_MODEL_FAMILIES[key].detect?.[kind]?.(info)) ?? null

/** ベースモデルが SD1.5 / SDXL 系（LoRA がキー名だけでは見分けられない系統）か */
export const isSdFamilyBaseModel = (baseModel: string | null | undefined) =>
  isUserModelBaseModel(baseModel) && BASE_MODEL_FAMILIES[baseModel].checkpointTextEncoderPrefix !== undefined

/** 今の生成サーバーで生成に使える系統と種類の組み合わせか */
export const generationSupported = (baseModel: string | null | undefined, kind: UserModelKind) =>
  isUserModelBaseModel(baseModel) && BASE_MODEL_FAMILIES[baseModel].generation && baseModelSupportsKind(baseModel, kind)
